// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Harbour - Express Server
 *
 * Main entry point for the application. Handles:
 * - OAuth 2.0 authentication with Linear
 * - Session management (MongoDB in production, file-based in development)
 * - Fetching and rendering projects/issues from Linear API
 * - Serving static landing page for unauthenticated users
 */
import 'dotenv/config'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { installAsyncErrorForwarding } from './lib/async-errors.js'

// Make Express 4 forward async-handler rejections to the error middleware
// (LIN-609). Must run before any route/Layer is created. See lib/async-errors.js.
installAsyncErrorForwarding()
import session from 'express-session'
import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { ensureIndexes, reportDeferredIndexes, scheduleDeferredIndexBuild } from './lib/db-indexes.js'
import { Scheduler } from './lib/scheduler.js'
import { MongoSessionStore } from './lib/session-store.js'
import { readSessionRows, writeSessionContent, isPageNavigation, makeWorkspaceCurrent } from './lib/session-codec.js'
import { createSessionOptions, resolveSessionSecret, SESSION_TTL_SECONDS } from './lib/session-options.js'
import { resolveCredentialKey, installCredentialKey, warnIfDefaultCredentialKey } from './lib/credential-envelope.js'
import { installFormNonceSecret } from './lib/form-nonce.js'
import { resolveDeploymentMode, isProduction, testRoutesEnabled } from './lib/deployment-mode.js'
import { PROXY_HOPS, createClientAddressCheck } from './lib/client-address.js'
import { ensureCredentialKeyCanary } from './lib/credential-key-canary.js'
import { UserPreferencesStore, VALID_THEMES, setThemeCookie } from './lib/user-preferences.js'
import { getWorkspaceOpenRouterKey as resolveOpenRouterKey, getUnattendedOpenRouterKey } from './lib/openrouter-key-resolver.js'
import { getWorkspaceNorthStar as resolveNorthStar, getWorkspaceNorthStarDocVersion as resolveNorthStarDocVersion } from './lib/north-star-resolver.js'
import { UNSCOPED, selectOwnerSessionRow, classifyWorkspaceFailure, describeWorkspaceResolution } from './lib/workspace-token-resolver.js'
import { selectOwnerWorkspaceTokenExcludingSuperseded } from './lib/superseded-selection.js'
import { refreshOwnerWorkspaceToken, refreshOwnerCredential } from './lib/workspace-token-refresh.js'
import { attemptSuspectCredentialRefresh as attemptSuspectCredentialRefreshImpl } from './lib/suspect-credential-refresh.js'
import { createWorkspaceTokenCache, workspaceTokenCacheKey, evictWorkspaceTokenPair, evictAllWorkspaceTokens } from './lib/workspace-token-cache.js'
import { CREDENTIAL_SOURCES, fingerprintCredential } from './lib/credential-diagnostics.js'
import { createRejectedCredentialRegistry } from './lib/rejected-credentials.js'
import { createRefreshOnResolveGate } from './lib/refresh-on-resolve-gate.js'
import { WorkspacePreferencesStore } from './lib/workspace-preferences.js'
import { WorkspaceHaltStore } from './lib/workspace-halt.js'
import { readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS } from './lib/poll-halt.js'
import { DispatchQueueStore } from './lib/dispatch-store.js'
import { scheduleStepBackfills } from './lib/step-state.js'
import { USAGE_SNAPSHOT_INTAKE_COLLECTION } from './lib/usage-snapshot-intake.js'
import { CustomPromptsStore } from './lib/custom-prompts-store.js'
import { CollectiveCharactersStore } from './lib/collective-characters-store.js'
import { CollectivePresetsStore } from './lib/collective-presets-store.js'
import { DispatchPresetsStore } from './lib/dispatch-presets-store.js'
import { DispatchTokenStore, DISPATCH_TOKEN_DEFAULT_TTL_SECONDS } from './lib/dispatch-tokens.js'
import { HarbourFeedbackTokenStore } from './lib/harbour-feedback-tokens.js'
import { ProxyTokenStore } from './lib/proxy-tokens.js'
import { ProxyEventStore } from './lib/proxy-events.js'
import { AgentStatusStore } from './lib/agent-status-store.js'
import { ObservationSessionsStore } from './lib/observation-sessions-store.js'
import { createObservationMaterializer } from './lib/observation-sessions-materializer.js'
import { createWorkspaceTitleResolver } from './lib/workspace-title-resolver.js'
import { FreeTierStore } from './lib/free-tier-store.js'
import { FREE_PLAN, allowanceOf, readAllowanceEnv } from './lib/plan-allowance.js'
import { RunSummaryCacheStore } from './lib/run-summary-cache.js'
import { AccountStore } from './lib/account-store.js'
import { AccountMergeLogStore } from './lib/account-merge-log.js'
import { CredentialLifecycleEventStore, CREDENTIAL_LIFECYCLE_EVENT_KINDS } from './lib/credential-lifecycle-events.js'
import { WorkspaceStore } from './lib/workspace-store.js'
import { AccountWorkspaceStore } from './lib/account-workspace-store.js'
import { createWorkspaceOwnerCheck } from './lib/workspace-owner.js'
import { createRunControlsResolver, setRunControlsResolver, requestFeatureFlags, resolveRunControls } from './lib/run-controls.js'
import { OwnerCredentialStore } from './lib/owner-credential-store.js'
import { ConnectionStore } from './lib/connection-store.js'
import { createWorkspaceRestore, accountKeepsSessionWithoutWorkspaces } from './lib/account-workspace-restore.js'
import { createHydrationMiddleware, createAccountReferentReader, createConnectionRefresher, createConnectionAccess, createCredentialReadability, createSweepConnectionDataLoader, rehydrateAfterRefresh, rehydrateBindingAfterRefresh, createAuthorizedAccountConnectionReader, createInstallationTokenResolver, createReferentHolderReader, heldConnectionCredentials, connectionBackedWritesEnabled, convertToConnectionBacked, CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE } from './lib/connection-credential.js'
import { createUrlKeyHolderFinder } from './lib/urlkey-holders.js'
import { createWorkspaceUrlKeyResolver } from './lib/workspace-urlkey.js'
import { createSecondaryBindingRemint } from './lib/connection-secondary-remint.js'
import { isConnectionBacked, activeBindingIsConnectionBacked, activeConnectionBackedBinding, readWorkspaceCredential } from './lib/connection-binding.js'
import { releaseConnectionCredential } from './lib/connection-lifecycle.js'
import { withHeldMarker } from './lib/held-connection-entry.js'
import { ObserverStateStore } from './lib/observer-state-store.js'
import { createObserverSweepRun } from './lib/observer-sweep.js'
import { createObserverPassRun } from './lib/observer-pass.js'
import { ObserverShadowLogStore } from './lib/observer-shadow-log.js'
import { createCredentialInvariantSweepRun } from './lib/credential-invariant-sweep.js'
import { createHourlyCleanupRun } from './lib/hourly-cleanup.js'
import { sweepAbandonedLocalAccounts } from './lib/abandoned-local-accounts.js'
import { createPricingConformanceSweepRun } from './lib/pricing-conformance-sweep.js'
import { readFileSync } from 'node:fs'
import { DISPATCH_CLAUDE_ALIAS_MODELS } from './lib/model-routing-harnesses.js'
import { DISPATCH_MODEL_SUGGESTIONS } from './lib/dispatch-harnesses.js'
import { resolveWorkerModelId } from './lib/model-pricing.js'
import { getSeenModels } from './lib/unpriced-models.js' // LIN-3094: models whose derived cost was null
import { LivenessAlarmStore } from './lib/liveness-alarm-store.js'
import { createLivenessAlarmSweepRun } from './lib/liveness-alarm-sweep.js'
import { createCiWakeSweepRun, createTickWorkspaceResolver } from './lib/ci-wake-sweep.js'
import { createLeftoverStep, workspaceIdResolverFrom } from './lib/dispatch-leftover-hook.js'
import { buildHeldWakeProvisionerFactory } from './lib/wake-credential.js'
import { createKpiDailyRollupRun } from './lib/kpi-daily-rollup.js'
import { SessionSummaryCacheStore } from './lib/session-summary-cache.js'
import { RunParagraphStore } from './lib/run-paragraph-store.js'
import { createRunParagraphPrecompute } from './lib/run-paragraph-hook.js'
import { createSessionSummaryPrecompute, createMaterializerPrecompute } from './lib/session-materializer-precompute.js'
import { ReportHistoryStore } from './lib/report-history-store.js'
import { ShipBiscuitHistoryStore } from './lib/ship-biscuit-history-store.js'
import { createOnTicketWrite } from './lib/ticket-close-closer.js'
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from './lib/records-store.js'
import { createRunRecords } from './lib/run-records.js'
import { createChangeBackstop, createChangePrReaders } from './lib/change-records.js'
import { setStandingPrReaderFor } from './lib/task-standing.js'
import { createRecordWrites } from './lib/records/writes.js'
import { configureHarbourCommentLedger } from './lib/harbour-comment-post.js'
import { configureCommentIngest } from './lib/comment-ingest.js'
import { askedOf } from './lib/asked-of.js'
import { flattenIssue as flattenRecordsIssue } from './lib/proxy-wire.js'
import { createListWorkspacePeople, storedNameOf } from './lib/workspace-people.js'
import { createTaskRecordsRoutes } from './routes/task-records.js'
import { createQuestionAnswerRoutes } from './routes/question-answers.js'
import { createProjectPageRoutes } from './routes/project-page.js'
import { createNotesPageRoutes } from './routes/notes-page.js'
import { HarbourCommentsStore } from './lib/harbour-comments-store.js'
import { SavedChatStore } from './lib/saved-chat-store.js'
import { RunProposalsStore } from './lib/run-proposals-store.js'
import { LlmCallLogStore } from './lib/llm-call-log.js'
import { TaskModeStore, readFilledRung } from './lib/task-mode-store.js'
import { CloseOutEventsStore } from './lib/close-out-events-store.js'
import { PromptTraceStore } from './lib/prompt-trace-store.js'
import { sweepTraceRetention } from './lib/prompt-trace-retention.js'
import { getProvider, getProviderForWorkspace, getAllProviders, localProvider } from './lib/providers/index.js' // barrel: owns the five self-registering provider imports (LIN-2010)
import { createProviderAuthRouter } from './routes/provider-auth-routers.js'
import { createJiraLinkLimiter } from './routes/jira-auth.js'
import { SharedRateLimitStore, RATE_LIMIT_HITS_COLLECTION, sweepRateLimitHits } from './lib/rate-limit-store.js'
import { LocalStore } from './lib/local-store.js'
import { buildForest, partitionCompleted, buildInProgressForest, buildRecentActivityForest, RECENT_WINDOW_DAYS, NO_PROJECT_ID, PERIODICALS_PROJECT_ID, expandToTreeContext, nodeKey } from './lib/tree.js'
import { isHiddenState, isTerminalState } from './lib/providers/state-map.js'
import { buildPeriodicalNodes } from './lib/periodicals.js'
import { renderPage, renderErrorPage, renderUpstreamAwareErrorPage, renderWorkspaceNotFoundPage, homeRowsContext, renderHomeRowsHtml } from './lib/render.js'
import { isAuthError, errorReference, clientErrorStatus, clientErrorMessage, badRequest, jsonError, serverError, unauthorized } from './lib/errors.js'
import { renderSourceErrorPage } from './lib/render-pages.js'
import { frameViewerContext } from './lib/components/frame.js'
import { readCutOf } from './lib/components/read-notice.js'
import { renderLandingPage } from './lib/render-landing.js'
import { parseLandingPage } from './lib/parse-landing.js'
import { refreshAccessToken, isDefinitiveRevocation, isTransientRefreshFailure } from './lib/token-refresh.js'
import { getActiveWorkspace, getWorkspaceByUrlKey, validateWorkspaceUrlKey, removeWorkspace, saveSession, applyAccessTokenToWorkspace, getWorkspaceToken, getWorkspaceTokenExpiry, getBindingsForWorkspace, getBindingCallScope, getBindingCredentials, getWorkspaceCallScope, linkProvider, unlinkProvider, setActiveProvider, remintActiveCredential, isActiveBinding, normalizeProvider, normalizeProviderName, matchTeamId, isPersistableTeamRef, sameKindSourceBound, oneSourcePerKindMessage, dropUnregisteredProviderEntries } from './lib/workspace.js'
import { REFRESH_STRATEGY, RELINK_CAUSE, refreshDeclarationFor, relinkNotice } from './lib/refresh-strategy.js'
import { refreshJiraAccessToken, isJiraOAuthConfigured } from './lib/providers/jira/oauth.js'
import { createWorkspaceRoutes, createWorkspaceCreationLimiter, addLocalWorkspace } from './routes/workspace.js'
import { createHeldConnectionRoutes } from './routes/held-connection.js'
import { createAccountMergeRoutes } from './routes/account-merge.js'
import { createEnsurePATSession, assertNoPATInProduction, patToken } from './lib/pat-session.js'
import { signInPolicyBootRefusal, localSignIn } from './lib/sign-in-policy.js'
import { createLocalRequestGuard, createEnsureLocalSession, listenHost } from './lib/local-sign-in.js'
import { createEmailAuthRoutes, accountHomeRedirect, createEmailSendLimiter } from './routes/email-auth.js'
import { createEmailTransport } from './lib/email-transport.js'
import { MagicLinkStore, MAGIC_LINK_COLLECTION } from './lib/email-auth.js'
import { resolveEmailTransportKind, resolveEmailTransportRefusal, resolveEmailLinkOrigin, resolveEmailLinkOriginWarning, isEmailSignInAvailable, resolvePromptStepMode } from './lib/email-availability.js'
import { createOpenRouterAuthRoutes } from './routes/openrouter-auth.js'
import { createDispatchRoutes } from './routes/dispatch.js'
import { ConsumerHeartbeatStore } from './lib/consumer-heartbeat-store.js'
import { createTaskModeRoutes } from './routes/task-mode.js'
import { createPipelineMergeRecorder, createSessionWorkspaceIdResolver } from './lib/close-out-merges.js'
import { createProxyRoutes, commentDedupe, seedProvenCredentialsAtBoot } from './routes/proxy.js'
import { requestUsageStoreFor } from './lib/request-usage-intake.js'
import { requestUsageLoader as createRequestUsageLoader } from './lib/request-usage-loader.js'
import { createProxyDefaultRoute } from './lib/settings-proxy-default.js'
import { createCopyFirstCardRoute } from './lib/settings-copy-first-card.js'
import { createMilestoneFunnelRoutes } from './routes/milestone-funnel.js'
import { createRunnerKitRoutes } from './routes/runner-kit.js'
import { createGettingStartedRouter } from './routes/getting-started.js'
import { createWorkspaceApiRoutes } from './routes/workspace-api.js'
import { isHermeticTestToken, shouldMockAi } from './lib/should-mock-ai.js'
import { getModelCatalog, CATALOG_CACHE_TTL_MS, _seedCatalogFromBodyForTests } from './lib/openrouter-catalog.js'
import { createLegacyRedirects } from './routes/legacy-redirects.js'
import { testMockTeams, testMockData } from './lib/sample-data/mock-data.js'
import { swimSampleData } from './lib/sample-data/swim-sample-data.js'
import { shipDenseSampleData } from './lib/sample-data/ship-dense-sample-data.js'
import { renderAuditPage } from './lib/render-audit.js'
import { renderPrivacyPolicy, renderTermsOfService } from './lib/render-legal.js'
import { renderStyleguide } from './lib/render-styleguide.js'
import { renderKpisPage } from './lib/render-kpis.js'
import { createWorkspaceKpisRoutes, workspaceKpisCacheFor } from './routes/workspace-kpis.js'
import { renderTemplatesPage } from './lib/render-templates.js'
import { collectKpiStats, toPublicKpis } from './lib/kpi-stats.js'
import { lineageIdentityOfRows } from './lib/dispatch-store.js'
import { createKpiPage } from './lib/kpi-page.js'
import { renderSettingsPage } from './lib/render-settings.js'
import { renderPromptsPage } from './lib/render-prompts.js'
import { renderCustomPromptsPage } from './lib/render-custom-prompts.js'
import { renderDispatchPage } from './lib/render-dispatch.js'
import { noJobBody, noJobNoticeOf } from './lib/components/dispatch-no-job.js'
import { renderSwipePage, orderIssuesForSwipe } from './lib/render-swipe.js'
import { rowDataByNodeKey } from './lib/task-board-view.js'
import { createHomeRowStates, createWaitingStanding, gatherTaskStates } from './lib/home-row-states.js'
import { waitingFragmentOf } from './lib/waiting-section.js'
import { titlesFromHeld } from './lib/open-questions.js'
import { createTaskFactsHolder, createTaskFactsRefresh, createPageCopyReader, createWorkspaceChangeHandler } from './lib/task-facts-holder.js'
import { createWorkspaceIssuesMemo } from './lib/workspace-issues-memo.js'
import { createKeyState } from './lib/key-state.js'
import { registerKeyStateHolders } from './lib/key-state-holders.js'
import { createQuestionTaskTitles } from './lib/question-task-titles.js'
import { createTaskDoneCache } from './lib/task-done-cache.js'
import { dispatchGuardTaskDoneCache } from './lib/dispatch-factory.js'
import { gatherHomeInputs, gatherHomePage, homeRowDataFor } from './lib/home-pipeline.js'
import { renderHomeShell } from './lib/home-shell.js'
import { setWorkspaceChangeListener } from './lib/tracker-changes.js'
import { renderDashboardAfterRefresh as renderRefreshedDashboard } from './lib/dashboard-refresh.js'
import { homeRowsFor, searchTasks, HOME_ROW_KINDS, SEARCH_MAX_LENGTH } from './lib/home-rows.js'
import { renderSwimPage } from './lib/render-swim.js'
import { renderShipPage } from './lib/render-ship.js'
import { createCollectiveRoutes } from './routes/collective.js'
import { createDashboardRoutes, runIsTerminal, enrichLoop, deriveRunWaiting } from './routes/dashboard.js'
import { readRunEvidence } from './lib/run-evidence.js'
import { createPrStateStore } from './lib/pr-state-store.js'
import { createSessionsFeedCache } from './lib/sessions-feed-cache.js'
import { fetchIssueContext } from './lib/linear.js'
import { createTaskChatRoutes } from './routes/task-chat.js'
import { createTaskEditRoutes } from './routes/task-edit.js'
import { createTaskCreateRoutes } from './routes/task-create.js'
import { createTaskPageRoutes } from './routes/task-page.js'
import { createTaskPageLoader } from './lib/task-page-loader.js'
import { createTaskShareRoutes } from './routes/task-share.js'
import { createTaskTimelineReader, createTimelineFragmentReader } from './lib/task-timeline.js'
import { createLibraryRouter } from './routes/library.js'
import { TaskShareStore } from './lib/task-share-store.js'
import { createWorkspaceRemovalRevoker } from './lib/workspace-removal-revocation.js'
import { createGuestTaskAccess } from './lib/task-share-access.js'
import { isAuthExemptPath } from './lib/guest-task-path.js'
import { signedOutGate, refuseSignedOut } from './lib/public-routes.js'
import { createLiveConsoleRoutes } from './routes/live-console.js'
import { createShipJourneyRoutes } from './routes/ship-journey.js'
import { createFlightCompanionRoutes } from './routes/flight-companion.js'
import { createPassagePlannerRoutes } from './routes/passage-planner.js'
import { createRunnerSetupRoutes } from './routes/runner-setup.js'
import { createShipBiscuitRoutes } from './routes/ship-biscuit.js'
import { yapClientFromEnv } from './lib/yap-client.js'
import { getLoopsForWorkspace } from './lib/pipeline-loops.js'
import { buildRunCounts } from './lib/runs-view.js'
import { renderRoadmapPage } from './lib/render-roadmap.js'
import { buildRoadmapModel } from './lib/roadmap.js'
import { renderProxyPage } from './lib/render-proxy.js'
import { renderSearchPage } from './lib/render-search.js'
import { suggestedModels, SUGGESTED_MODEL_IDS, FREE_TIER_MODEL_IDS, setLlmCallRecorder, setPromptTraceRecorder, getPaidEnvKey, getFreeTierModelConfigWarning, streamChatWithTools } from './lib/openrouter.js'
import { resolveOpenRouterSource } from './lib/chat-request.js'
import { resolveWorkspaceModel, resolveAiOperationModel, jobModelResolver, getWorkspaceFeatures, isWorkspaceFeatureEnabled, setWorkspaceFeature, resolveDispatchDefaults } from './lib/workspace-preferences.js'
import { getFeatureFlags, isValidFeatureKey, WORKSPACE_FEATURES } from './lib/feature-defaults.js'
import { projectLegacy, prefillDefaults } from './lib/model-routing.js'
import { ModelRoutingStore } from './lib/model-routing-store.js'
import { createSettingsModelRoutes } from './routes/settings-model.js'
import { createSettingsRouter } from './routes/settings.js'
import { settingsAreaUrl } from './lib/settings-areas.js'
import { WorkspaceChangeLogStore, OUTSIDE_SETTINGS_REASON, UNNAMED_MEMBER } from './lib/workspace-change-log.js'
import { getDeployInfo } from './lib/deploy-info.js'
import { securityHeaders } from './lib/security-headers.js'
import { publicOrigin, requestOriginOrNull } from './lib/public-origin.js'
import { hstsHeader, defaultCacheControl } from './lib/response-headers.js'
import { createVendorAssetsRouter } from './lib/vendor-assets.js'

// =============================================================================
// Environment Variable Validation
// =============================================================================
// Validate required environment variables at startup to fail fast with clear errors
const oauthEnvVars = ['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_REDIRECT_URI'];

// NODE_ENV (LIN-4679): resolved first, so an unset or misspelled mode, or a
// hosted deployment (lib/deployment-mode.js HOSTING_MARKERS) not in production
// mode, refuses to boot before any other refusal and before the database is
// touched. Every production-only check below reads lib/deployment-mode.js.
// SESSION_SECRET (LIN-619): production refuses to start without a real secret.
// Other environments fall back to the public default, with a warning.
// LINEAR_ACCESS_TOKEN (LIN-4073): production refuses to start with one set, since
// PAT auto-login would sign every signed-out visitor in as its owner.
// HARBOUR_SIGN_IN (LIN-4702): set to email, refuses to start unless email sign-in works; set to local
// (LIN-4613), refuses to start in production or with PAT mode on.
// CREDENTIAL_ENCRYPTION_KEY (LIN-4661): production refuses to start without a
// valid key (missing, blank, not 32 bytes, or a published placeholder), since it
// encrypts every stored provider credential (lib/credential-envelope.js).
let sessionSecret;
let credentialKey;
try {
  resolveDeploymentMode(process.env);
  sessionSecret = resolveSessionSecret(process.env);
  assertNoPATInProduction(process.env);
  // HARBOUR_SIGN_IN (LIN-4702, lib/sign-in-policy.js): with email the only way in, refuse to start when email
  // sign-in is unavailable (nobody could sign in), when PAT mode is on (it signs visitors in, not by email), or
  // on a value it does not know. Unset passes, so a locally hosted Harbour is unchanged. HARBOUR_SIGN_IN=local
  // (LIN-4613, lib/local-sign-in.js) is refused in production and with PAT mode on.
  const signInRefusal = signInPolicyBootRefusal(process.env, { emailAvailable: isEmailSignInAvailable(process.env), patOn: Boolean(patToken(process.env)), production: isProduction(process.env) });
  if (signInRefusal) throw new Error(signInRefusal);
  credentialKey = resolveCredentialKey(process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
if (sessionSecret.usedDefault) {
  console.warn('Warning: SESSION_SECRET not set, using default (not secure for production)');
}
installCredentialKey(credentialKey);
warnIfDefaultCredentialKey(credentialKey);
process.env.SESSION_SECRET = sessionSecret.secret;
// LIN-4687: the local-workspace form's nonce is keyed from the session secret
// (lib/form-nonce.js), so every instance verifies what any instance rendered.
installFormNonceSecret(sessionSecret.secret);

// OAuth vars: warn at startup but don't exit — show errors in web UI instead
if (process.env.NODE_ENV !== 'test') {
  const missingVars = oauthEnvVars.filter(v => !process.env[v]);
  if (missingVars.length > 0) {
    console.warn(`Warning: Missing OAuth environment variables: ${missingVars.join(', ')}`);
    console.warn('The app will start, but Linear OAuth login will be unavailable until these are set.');
  }

  // OPENROUTER_API_KEY foot-gun (LIN-961): a present-but-empty/whitespace value
  // is silently treated as unset and every proxy LLM call falls back to the free
  // tier — surfacing later only as a misleading "Service busy, try again later"
  // 429. Catch it at boot rather than at first 429.
  if (process.env.OPENROUTER_API_KEY !== undefined && !getPaidEnvKey()) {
    console.warn('Warning: OPENROUTER_API_KEY is set but empty/whitespace — it will be treated as unset.');
    console.warn('Proxy LLM calls will fall back to the free tier (OPENROUTER_FREE_TIER_KEY) if configured, else fail.');
  }

  // OPENROUTER_FREE_TIER_MODEL foot-gun (LIN-1333): the resolver fails closed, so an
  // uncurated id degrades silently to DEFAULT_MODEL and the operator never learns
  // their setting was ignored. Surface it at boot, where they'll see it.
  const freeTierModelWarning = getFreeTierModelConfigWarning();
  if (freeTierModelWarning) {
    console.warn(`Warning: ${freeTierModelWarning}`);
  }
}

// Personal Access Token mode: auto-authenticate without OAuth
if (patToken()) {
  console.log('PAT mode: LINEAR_ACCESS_TOKEN is set. Users will be auto-authenticated.');
}

// =============================================================================
// Constants
// =============================================================================
// SESSION_TTL_SECONDS and the cookie maxAge live in lib/session-options.js
// (LIN-1892 S2-2), shared with the tests that run real express-session.
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutes before expiry

// LIN-4613: the folder this file lives in. Everything the server reads from its own package (pages, static
// files, the archive, the default data folder) is found from here, never from the folder it was started in,
// so `npx @jkershaw/harbour` and a project's dev dependency serve their pages and write nothing in the caller's folder.
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))

// =============================================================================
// Landing Page Setup
// =============================================================================
// Pre-render static content for unauthenticated users from content/landing.md.
// This is parsed once at startup to avoid re-parsing on every request.
const landingData = parseLandingPage(path.join(PACKAGE_ROOT, 'content', 'landing.md'))
// LIN-769: same cancelled-hiding as the live dashboard, applied to the static
// preview so the two surfaces stay consistent.
const landingForest = buildForest(landingData.issues.filter(issue => !isHiddenState(issue)))
const landingTrees = landingData.projects
  .sort((a, b) => a.sortOrder - b.sortOrder)
  .map(project => {
    const { roots } = landingForest.get(project.id) || { roots: [] }
    const { incomplete, completed, completedCount } = partitionCompleted(roots)
    return { project, incomplete, completed, completedCount }
  })

// The landing (LIN-980) owns the brand hero itself; it gates
// the GitHub CTA on the SAME `isGitHubConfigured()` predicate as the
// /auth/github route guard and the settings add affordance (LIN-761), threaded
// per-request at the render call sites below so the three can never disagree.

// =============================================================================
// Database & Session Setup
// =============================================================================
// Uses MongoDB in production (via MONGODB_URI) or MangoDB (file-based) in development.
// MangoDB stores data in the package's own data/ folder by default (LIN-4613: found from PACKAGE_ROOT,
// not the current folder, so `npm start` from the repo root is unchanged); HARBOUR_DATA_DIR overrides it
// so an out-of-tree caller — the full-system hermetic test suite, or the `harbour` bin (bin/harbour.js,
// which always sets it) — points each run at its own folder and never writes inside the package.
const dbClient = process.env.MONGODB_URI
  ? new MongoClient(process.env.MONGODB_URI)
  : new MangoClient(process.env.HARBOUR_DATA_DIR || path.join(PACKAGE_ROOT, 'data'))

await dbClient.connect()
const db = dbClient.db('linear-viewer')

// Credential key canary (LIN-4661, LIN-1522 plan D2): before anything reads a
// stored credential, refuse to start against a database written with another
// key. A wrong key would otherwise read every stored credential as absent, and
// an absent durable credential unlinks its workspace.
try {
  await ensureCredentialKeyCanary(db)
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

// Boot-time index creation (LIN-610). Idempotent — running on every boot is the
// deploy mechanism (no migration framework). Best-effort per index, so a failed
// build can never wedge startup. Must run after connect and before app.listen.
// Builds the boot tier only (LIN-3811): deferred specs are not built here. After
// listen they are reported (reportDeferredIndexes) and built once in the
// background (scheduleDeferredIndexBuild, LIN-3865), both below app.listen.
await ensureIndexes(db)

// Leader-safe scheduler substrate (LIN-2128). `scheduler-locks` is a pure
// composite-`_id`-lookup collection (see lib/db-indexes.js's excluded-
// collections convention), so it gets no INDEX_SPECS entry above. No job is
// registered here — LIN-2114 P1-3 (LIN-2131) is this scheduler's first real
// consumer and owns the sweep's `run` callback; construction, and arming the
// timers of whatever gets registered, are this ticket's whole scope.
const scheduler = new Scheduler({ collection: db.collection('scheduler-locks') })

const sessionsCollection = db.collection('sessions')
const userPreferencesCollection = db.collection('user-preferences')

const sessionStore = new MongoSessionStore({
  collection: sessionsCollection,
  ttl: SESSION_TTL_SECONDS
})

const userPreferencesStore = new UserPreferencesStore({
  collection: userPreferencesCollection
})

// Workspace preferences (LIN-283): shared across all users of a Linear org,
// keyed by urlKey. Holds the workspace AI model selection so that UI and
// proxy traffic use the same model.
const workspacePreferencesCollection = db.collection('workspace-preferences')

// Model routing (LIN-3853): every job's harness/model/effort, the group defaults, the
// change log and the table presets. The resolvers read it; the old preference fields are
// only its migration source. The lambdas close over stores declared further down, which
// is safe because nothing calls them until the server is handling requests.
const modelRoutingStore = new ModelRoutingStore({
  collection: db.collection('model-routing'),
  logCollection: db.collection('model-routing-log'),
  presetsCollection: db.collection('model-routing-presets'),
  getPreferences: (urlKey) => workspacePreferencesStore.getWorkspacePreferences(urlKey),
  // Read-time only; no name is ever stored in the log. An account that still exists reads as
  // "a member" until accounts carry a display name (item 4 of LIN-3820 owns the log's page);
  // one that is gone or erased reads as "former member" in the store.
  resolveActorName: async (accountId) => {
    const account = await accountStore.getAccount(accountId)
    return account ? (account.displayName || UNNAMED_MEMBER) : null
  }
})
const workspacePreferencesStore = new WorkspacePreferencesStore({
  collection: workspacePreferencesCollection,
  routingStore: modelRoutingStore
})

// Custom prompts (workspace-scoped)
const customPromptsCollection = db.collection('custom-prompts')
const customPromptsStore = new CustomPromptsStore({
  collection: customPromptsCollection
})

// Workspace halt (LIN-2994/LIN-3023): operator pause/stop, unindexed _id-only lookup.
const workspaceHaltCollection = db.collection('workspace-halt')
const workspaceHaltStore = new WorkspaceHaltStore({
  collection: workspaceHaltCollection
})

// Workspace change log (LIN-3846): settings changes that affect everyone, outside
// model routing (periodic reviews, run halt). Not model-routing-log: that log's
// `seq` is the routing table's version. Ids only; names resolve at read time.
const workspaceChangeLogStore = new WorkspaceChangeLogStore({
  collection: db.collection('workspace-change-log'),
  resolveActorName: async (accountId) => {
    const account = await accountStore.getAccount(accountId)
    return account ? (account.displayName || UNNAMED_MEMBER) : null
  }
})
// Every halt writer (Settings, the Dispatch page, the proxy route) lands in the log through
// the store's hook, so the log never misses a change. A hook failure never fails the halt.
workspaceHaltStore.setOnChange(({ urlKey, from, to, via, setBy, reason }) =>
  workspaceChangeLogStore.record({
    urlKey, setting: 'halt', from, to,
    reason: reason || OUTSIDE_SETTINGS_REASON,
    actor: { via: via === 'proxy' ? 'proxy' : 'page', ...(setBy ? { id: setBy } : {}) }
  }))

// Collective characters (personas the user picks for the experimental Collective
// discussion, LIN-1048). Partitioned by the anchor workspace urlKey; each record
// carries its own repo binding. Mirrors the custom-prompts store shape.
const collectiveCharactersCollection = db.collection('collective-characters')
const collectiveCharactersStore = new CollectiveCharactersStore({
  collection: collectiveCharactersCollection
})

// Collective preset meetings (LIN-1050, S4). Custom rows only — the 6 built-in
// seed presets are frozen module constants (lib/collective-preset-defs.js), not
// rows in this collection. Partitioned by the anchor workspace urlKey, mirrors
// the collective characters store shape minus its recent/auto-record half.
const collectivePresetsCollection = db.collection('collective-presets')
const collectivePresetsStore = new CollectivePresetsStore({
  collection: collectivePresetsCollection
})

// Dispatch presets (LIN-1390 S1). Workspace-scoped, reusable dispatch
// model/harness routing configs a user can select at dispatch time (or an
// autopilot item inherits from its anchor); no built-in half, and — unlike
// the collective preset store above — presets here are editable in place.
const dispatchPresetsCollection = db.collection('dispatch-presets')
const dispatchPresetsStore = new DispatchPresetsStore({
  collection: dispatchPresetsCollection
})

// Local provider backing store (LIN-356). One scope-partitioned collection
// holds projects + issues for `provider: 'local'` workspaces. Injecting it here
// keeps registration import-driven (the import above self-registers the
// provider) while the store/collection is wired at boot like every other store.
// No-op for Linear/legacy workspaces — getProviderForWorkspace only resolves
// 'local' for a workspace that opts in via its provider field.
const localIssuesCollection = db.collection('local-issues')
const localStore = new LocalStore({ collection: localIssuesCollection })
localProvider.configure({ store: localStore })

// Dispatch queue collections
const dispatchQueueCollection = db.collection('dispatch-queue')
const dispatchTokensCollection = db.collection('dispatch-tokens')
const dispatchHistoryCollection = db.collection('dispatch-history')
const kpiDailyRollupCollection = db.collection('kpi-daily-rollup')
// LIN-3257 (M1 shadow): additive, optional storage for the wake-shadow verdict,
// per-day tally and per-edge prior. Nothing on the delivery path reads it — the
// write is best-effort and the proxy reads are read-only. Absent ⇒ no-op.
const wakeShadowCollection = db.collection('wake_shadow')

const dispatchQueueStore = new DispatchQueueStore({
  collection: dispatchQueueCollection,
  historyCollection: dispatchHistoryCollection,
  wakeShadowCollection,
  // LIN-4203: counts the legacy [usage] snapshot posts an old runner still sends (accepted, never rejected).
  usageSnapshotCollection: db.collection(USAGE_SNAPSHOT_INTAKE_COLLECTION),
  ttl: 24 * 60 * 60 // 24 hours
})
// LIN-4080: the wake-mint gate reads the operator halt (`stop` only) through this
// late-bound reader, the single shared WorkspaceHaltStore. A failed read is "not
// halted" (fail open), so the reader never blocks a feedback write.
dispatchQueueStore.setHaltReader(urlKey => workspaceHaltStore.getWorkspaceHalt(urlKey))

const dispatchTokenStore = new DispatchTokenStore({
  collection: dispatchTokensCollection,
  defaultTtlSeconds: DISPATCH_TOKEN_DEFAULT_TTL_SECONDS // LIN-3618: new dispatch tokens live 90 days
})

// LIN-3421: hoisted from beside its routes — the workspace routes mount (earlier
// in this file) needs it for the removal revoker, or boot throws.
const taskShareStore = new TaskShareStore({ collection: db.collection('task_share_links') })

// Short-TTL single-use tokens that authorise repo-level Claude hooks to
// post feedback against a specific Harbour dispatch item. Bound to the
// itemId at mint time, so leak surface is one feedback POST per item.
const harbourFeedbackTokensCollection = db.collection('harbour-feedback-tokens')
const harbourFeedbackTokenStore = new HarbourFeedbackTokenStore({
  collection: harbourFeedbackTokensCollection
})

// Proxy collections
const proxyTokensCollection = db.collection('proxy-tokens')
const proxyEventsCollection = db.collection('proxy-events')

const proxyTokenStore = new ProxyTokenStore({
  collection: proxyTokensCollection
})

// LIN-4656: the proxy limiter's proven-credential set lives in process, so a
// restart would put every valid token back in its address's shared bucket until
// it reached auth once. Seed it from the token store before listen; bounded and
// non-fatal (a slow or failing store logs and boots with today's behaviour).
await seedProvenCredentialsAtBoot({ proxyTokenStore })

const proxyEventStore = new ProxyEventStore({
  collection: proxyEventsCollection
})

// Agent status tracking
const agentStatusCollection = db.collection('foreman-status')
const agentStatusStore = new AgentStatusStore({
  collection: agentStatusCollection
})

// Observation sessions read-model (LIN-623): a durable, materialized projection of
// the autopilot sessions the Observation feed renders, so the hot poll is a cheap
// per-workspace lookup that survives deploys instead of replaying 30 days of logs.
// The materializer keeps it current via the stores' onWrite hooks. The hook is
// assigned AFTER the materializer is built (it depends on both stores) — `onWrite`
// is read at call time, so late assignment closes the dependency cycle cleanly.
const observationSessionsCollection = db.collection('observation-sessions')
const observationSessionsStore = new ObservationSessionsStore({
  collection: observationSessionsCollection
})
const observationMaterializer = createObservationMaterializer({
  dispatchStore: dispatchQueueStore,
  agentStatusStore,
  observationSessionsStore,
  // LIN-962: resolve real task titles at the read/serve seam so Observation
  // Level-2 cards whose loops lack `issueTitle` show a title, not a bare
  // identifier. Off the hot poll path; `resolveWorkspaceTitles` is a hoisted
  // fn declared below (safe to reference here — invoked only at write time).
  resolveWorkspaceTitles
})
// Shared Observation sessions-feed cache (LIN-617). One process-wide instance,
// passed to BOTH the dashboard router (which reads it on the /sessions path) and
// the test router (which exposes a /test/clear-* invalidation seam), so the E2E
// reset can drop the cached feed and not race a stale pre-seed payload (LIN-799).
const sessionsFeedCache = createSessionsFeedCache()
// Fire-and-forget recompute on every feed-relevant dispatch/status write.
dispatchQueueStore.onWrite = ({ urlKey, runId, issueIdentifier }) =>
  observationMaterializer.rebuildForWrite(urlKey, { runId, issueIdentifier })
agentStatusStore.onWrite = ({ urlKey, issueIdentifier }) =>
  observationMaterializer.rebuildForWrite(urlKey, { issueIdentifier })

// LIN-4687: the shared per-address rate-limit count (lib/rate-limit-store.js).
// The signed-out limiters below count here, never in a process's memory, so a
// budget survives a restart or a deploy overlap and holds if production is
// scaled past one instance. One store per limiter, each with its own prefix;
// the hourly cleanup sweeps the collection.
const rateLimitHitsCollection = db.collection(RATE_LIMIT_HITS_COLLECTION)
const sharedLimitStore = (prefix) => new SharedRateLimitStore({ collection: rateLimitHitsCollection, secret: sessionSecret.secret, prefix })
const workspaceCreationLimiter = createWorkspaceCreationLimiter({ store: sharedLimitStore('workspace-new') })
const emailSendLimiter = createEmailSendLimiter({ store: sharedLimitStore('email-send') })
const jiraLinkLimiter = createJiraLinkLimiter({ store: sharedLimitStore('jira-link') })

// Free tier usage tracking
const freeTierCollection = db.collection('free-tier-usage')
// LIN-3706: the allowance env is read once, here, and the plan's numbers are the
// defaults (lib/plan-allowance.js).
const freeTierAllowance = allowanceOf(FREE_PLAN, readAllowanceEnv())
const freeTierStore = new FreeTierStore({
  collection: freeTierCollection,
  hourlyLimit: freeTierAllowance.promptsPerHour,
  // LIN-3238: the per-account fresh-run limit. The dispatch store is the SAME
  // instance the queue/history live in — without it `checkRun` returns
  // `unverified` and every free-tier dispatch would 503.
  runLimit: freeTierAllowance.runsPerDay,
  dispatchStore: dispatchQueueStore
})

// Run summary cache (LIN-509): AI-generated short summaries of autopilot runs
// (Loops), keyed `${workspaceId}:${loopId}`. 30-day TTL matches loop retention.
const runSummaryCacheCollection = db.collection('run-summary-cache')
const runSummaryCacheStore = new RunSummaryCacheStore({
  collection: runSummaryCacheCollection
})

// Session summary cache (LIN-592): AI-generated one-sentence rollups of whole
// autopilot sessions (orchestrator + spawned workers), keyed
// `${workspaceId}:${sessionId}`. 30-day TTL matches loop/run-summary retention.
const sessionSummaryCacheCollection = db.collection('session-summary-cache')
const sessionSummaryCacheStore = new SessionSummaryCacheStore({
  collection: sessionSummaryCacheCollection
})

// Run paragraph store (LIN-3253, LIN-2948 S3): the durable home for the one
// plain-language paragraph per run, keyed `${urlKey}:${runId}`. NO TTL —
// dispatch evidence is lifetime-retained (LIN-3163), so the paragraph must
// outlive the 7- and 30-day caches. Modelled on the session-summary cache minus
// the TTL; the `{urlKey, runId}` pair is a declared unique index.
const runParagraphCollection = db.collection('run-paragraph')
const runParagraphStore = new RunParagraphStore({
  collection: runParagraphCollection
})
// LIN-3856 (D2): both precomputes resolve their model from the routing store, with the
// free-tier clamp applied when the credential is the shared free key.
const precomputeResolveModel = jobModelResolver(workspacePreferencesStore)
// LIN-4198: per-request usage records (POST .../usage). Built by lib/request-usage-intake.js so this file never names the collection.
const requestUsageStore = requestUsageStoreFor(db)
// LIN-4201: the one request-records loader every cost reader is given (lib/request-usage-loader.js). Built once, here.
const requestUsageLoader = createRequestUsageLoader(requestUsageStore)
const precomputeRunParagraph = createRunParagraphPrecompute({
  runParagraphStore,
  requestUsageLoader,
  isTerminal: runIsTerminal,
  resolveModel: precomputeResolveModel,
  freeTierStore // LIN-3875: the hourly free-tier gate on the shared free key
})

// Background session-summary precompute (LIN-632) plus the run-paragraph
// precompute (LIN-3253). Late-wired into the observation materializer once the
// stores exist: whenever a session is (re)materialized, generate its run
// paragraph (step end or close-out, gated on inputHash), and — for a terminal
// session — its one-sentence rollup ahead of time so the first user click is a
// cache hit. This runs at WRITE time with NO user session, so it resolves an
// OpenRouter key server-side (OPENROUTER_API_KEY → free-tier) and SKIPS cleanly
// when neither is configured — never blocking, never throwing into the read-model
// write it rode in on. The composition itself lives in
// lib/session-materializer-precompute.js so it is testable (review R2).
const precomputeSessionSummary = createSessionSummaryPrecompute({
  sessionSummaryStore: sessionSummaryCacheStore,
  isTerminal: runIsTerminal,
  runSummaryStore: runSummaryCacheStore,
  resolveModel: precomputeResolveModel,
  freeTierStore // LIN-3875
})

observationMaterializer.precomputeSessionSummary = createMaterializerPrecompute({
  precomputeRunParagraph,
  precomputeSessionSummary
})

// Report history (LIN-299): durable per-workspace roadmap report runs
const reportHistoryCollection = db.collection('report-history')
const reportHistoryStore = new ReportHistoryStore({
  collection: reportHistoryCollection
})

// Ship's Biscuit editions (LIN-818): durable per-workspace generated newspaper
// editions (front page + index). No TTL, per-workspace count-capped, modelled on
// report-history above.
const shipBiscuitHistoryCollection = db.collection('ship-biscuit-editions')
const shipBiscuitHistoryStore = new ShipBiscuitHistoryStore({
  collection: shipBiscuitHistoryCollection
})

// The old ruling collections are history (LIN-4541, LIN-4529 P7b-2): the task-bound rulings the retired scan wrote, the
// proposed dismissals, and the shelves (LIN-4540). A question is a question record and its answer a decision record. No
// code reads or writes them; they stay in the erasure inventory (INVENTORY) so an erasure still reaches them
// (tests/unit/lin-4541-ruling-stores-retired.test.js).
// LIN-4493: the records store (lib/records-store.js) behind /api/proxy/records. Versions are kept, so the
// unique version index (lib/db-indexes.js) is what makes a concurrent write of one version a conflict.
const recordsStore = new RecordsStore({
  records: db.collection(RECORDS_COLLECTION),
  refs: db.collection(REFS_COLLECTION),
  queryLog: db.collection(QUERY_LOG_COLLECTION)
})
// The run lifecycle seam: a run opens when its row is taken and ends on its terminal marker (lib/run-records.js).
// LIN-4501 (P1): the task for a ticket, made if it has none, through the one checked writer (lib/records/writes.js
// `taskOfTicket`, the same pipeline a body's tickets go through). Built once here and shared by the dispatch seat
// (`dispatchQueueStore.taskOnDispatch`, lib/dispatch-factory.js taskOnDispatch) and the take fallback (the run seam's
// `taskOfTicket`, lib/run-records.js). The tracker read is the workspace's own credential, or the dispatch's access
// when the seat passes one.
async function readTicketAt(access, ref) {
  const issue = await access.provider.issueDetail(access.token, ref);
  return issue ? flattenRecordsIssue(issue) : null;
}
async function workspaceTicketAccess(urlKey) {
  const granted = await resolveWorkspaceAccess(urlKey);
  if (!granted?.token || !granted?.provider) throw new Error(`tracker unavailable: ${granted?.reason || 'no access'}`);
  return { provider: getProviderForWorkspace({ provider: granted.provider }), token: granted.scope ?? granted.token };
}
const ticketWriter = createRecordWrites({ recordsStore, isTerminalState, readTicket: readTicketAt, askedText: askedOf })
async function taskForTicketAt(urlKey, ticket, resolveAccess = null) {
  const held = await recordsStore.taskForTicket(urlKey, ticket);
  if (held) return { id: held };
  const access = resolveAccess ? await resolveAccess() : await workspaceTicketAccess(urlKey);
  if (!access) return { problem: `${ticket}: no tracker access` };
  return ticketWriter.taskOfTicket(access, urlKey, ticket, 'dispatch');
}
dispatchQueueStore.taskOnDispatch = (urlKey, ticket, resolveAccess) => taskForTicketAt(urlKey, ticket, resolveAccess)
// LIN-4516: one per-workspace PR reader for the change records: the backstop (LIN-4515) and the verdict route's
// refresh (routes/proxy-records.js) both read PRs through it, on the same cache and credential.
const changePrReaderFor = createChangePrReaders({
  // LIN-4515 (beat 4): the backstop's PR reader is the close-out chain's: the workspace's own credential, the owner's
  // installation token for a Linear- or Jira-bound repo, the shared cache. The installation resolver is a `const` below,
  // so it is reached through a closure (a direct reference here is a temporal-dead-zone error at boot).
  resolveAccess: async (urlKey) => {
    const granted = await resolveWorkspaceAccess(urlKey);
    return granted?.token && granted?.provider ? { callScope: granted.scope ?? granted.token, providerKind: granted.provider } : null;
  },
  resolveWorkspaceId: createSessionWorkspaceIdResolver({ sessionsCollection }),
  installationTokenFor: (args) => installationTokenFor(args),
})
// LIN-4518 (P5 step 1): every standing read refreshes change heads through the same per-workspace reader (lib/task-standing.js).
setStandingPrReaderFor(changePrReaderFor)
dispatchQueueStore.runRecords = createRunRecords({ recordsStore, readRow: (urlKey, id) => dispatchQueueStore.rowForRunRecords(urlKey, id), taskOfTicket: (urlKey, ticket) => taskForTicketAt(urlKey, ticket), changeBackstop: createChangeBackstop({ recordsStore, prReaderFor: changePrReaderFor }) })
// Harbour-comments ledger (LIN-2648, WS1 of LIN-2241): durable record of which
// comment ids Harbour itself wrote, keyed (urlKey, commentId). No TTL — see
// lib/harbour-comments-store.js for the full coverage-semantics docstring.
const harbourCommentsCollection = db.collection('harbour-comments')
const harbourCommentsStore = new HarbourCommentsStore({
  collection: harbourCommentsCollection
})
// LIN-4535 (P5), LIN-4548: every comment Harbour posts is recorded in the ledger, its author settled at the post from the
// credential that sent it (lib/harbour-comment-post.js: a person's own files their finding there). A comment typed in the
// tracker reaches its task as a finding through lib/comment-ingest.js, which skips the ledgered ones. The cutover
// (set at boot below for the workspaces that exist; at creation for a new one) keeps older comments out of the ingest.
configureHarbourCommentLedger(harbourCommentsStore)
configureCommentIngest({
  writes: ticketWriter,
  listPeople: (urlKey) => listWorkspacePeople(urlKey),
  cutoffOf: async (urlKey) => {
    const at = (await workspaceStore.getWorkspaceByUrlKey(urlKey))?.commentCutoverAt;
    return at ? new Date(at).getTime() : null;
  },
  ledger: harbourCommentsStore,
  taskForTicket: (urlKey, ticket) => recordsStore.taskForTicket(urlKey, ticket),
  taskOfTicket: async (ctx, urlKey, ticket) => (await ticketWriter.taskOfTicket(ctx, urlKey, ticket, 'harbour'))?.id ?? null,
})

// Saved chats (LIN-1008): durable, resumable task-chat transcripts, private per
// {urlKey, accountId}. Content-bearing → session-auth only, with ONE narrow,
// deliberate exception (LIN-2634): passed to createProxyRoutes below for
// exactly one creator-scoped, read-only query (GET .../flight-companion/
// transcripts) — still never passed to createWorkspaceApiRoutes / kpi-stats
// (the prompt-trace privacy boundary), and otherwise still only into the
// task-chat + test route factories.
const savedChatsCollection = db.collection('saved-chats')
const savedChatStore = new SavedChatStore({
  collection: savedChatsCollection
})

// Run proposals (LIN-3254): durable, no-TTL proposals a run-scoped chat turn
// made about one run, scoped {urlKey, runId}. Session-auth only, like saved
// chats above — content-bearing and never on the proxy or /kpis surfaces.
const runProposalsCollection = db.collection('run-proposals')
const runProposalsStore = new RunProposalsStore({
  collection: runProposalsCollection
})

// LLM call log (LIN-418): per-call metadata (model, provider, tokens, cost, time).
// Registered as the openrouter client's recorder hook so every LLM call is logged
// without the client importing the store.
const llmCallLogCollection = db.collection('llm-call-log')
const llmCallLogStore = new LlmCallLogStore({
  collection: llmCallLogCollection
})
setLlmCallRecorder((call) => llmCallLogStore.record(call))

// Prompt traces (LIN-578): content-bearing sibling of the metadata log above.
// Captures the full AI recommendation generation (rendered input + output) for
// debug/eval. Registered as the openrouter client's trace recorder hook so both
// recommendation seams persist a trace without the client importing the store.
// Session-auth read only — NEVER exposed on the proxy token-auth surface or /kpis.
const promptTraceCollection = db.collection('prompt-traces')
const promptTraceStore = new PromptTraceStore({
  collection: promptTraceCollection
})
setPromptTraceRecorder((trace) => promptTraceStore.record(trace))

// Accounts (LIN-1327): the durable human-tied account record; identities attach
// per (provider, scope). Wired into every sign-in path's `establishAccount` call
// as of LIN-1329 (Phase C) — see lib/account-session.js.
const accountsCollection = db.collection('accounts')
const accountStore = new AccountStore({ collection: accountsCollection })

// Account merge log (LIN-2233, L2.2 of the LIN-2231 design): durable,
// append-only record of confirmed account merges (routes/account-merge.js's
// POST /auth/merge/confirm), since a merge is rare/high-consequence and must
// survive Railway's rolling ~7-day log window.
const accountMergeEventsCollection = db.collection('account-merge-events')
const accountMergeLogStore = new AccountMergeLogStore({ collection: accountMergeEventsCollection })

// Durable workspaces (LIN-1328, Phase B). `workspaceStore` holds the urlKey
// registry (LIN-3700, step 1 of LIN-3394): the bind sites record
// `{id, urlKey, provider}` through `recordWorkspace` (lib/workspace-registry.js),
// and it reaches each of them explicitly, no default. The registry is
// informational: the people reader and, for `linear`/`jira` only, the signed-out
// connection-first arm (`rememberedProvider` below, LIN-4688) read it, and a
// missing row keeps their old behaviour. It is still passed to NO session read
// site — LIN-1330 (Phase D) moves reads off the session `workspaces` blob onto it.
// `accountWorkspaceStore` (the account↔workspace membership edge) is DIFFERENT:
// LIN-1329 (Phase C) wires every sign-in path to bind the account to the
// session workspace's existing id via `establishAccount`, independent of
// whether a durable `Workspace` document exists yet.
const workspacesCollection = db.collection('workspaces')
const workspaceStore = new WorkspaceStore({ collection: workspacesCollection })
// LIN-4535 (P5, D5): the comment-ingest cutover, set-if-absent for every workspace at this boot. A workspace made after
// this boot gets its cutover at creation (WorkspaceStore.createWorkspace), so its older comments never count.
await workspaceStore.setCommentCutoversIfAbsent(new Date())
const accountWorkspacesCollection = db.collection('account-workspaces')
const accountWorkspaceStore = new AccountWorkspaceStore({ collection: accountWorkspacesCollection })

// LIN-3131 S2b.1: late-bind the owner-check seam now that both stores it
// composes exist. `proxyTokenStore` is built above (before these), so the seam
// is injected here rather than at construction; an unwired seam fails the
// grant mint closed with OWNER_CHECK_UNAVAILABLE. Keys on `workspaceId`
// (the account↔workspace edge, LIN-1892 S1), reusing #1601's
// `getWorkspaceOwnerAccountId` — no parallel owner model. LIN-3137 J5 hoists it
// into a named const so the legacy dispatch-token mint consumes the SAME seam.
const workspaceOwnerCheck = createWorkspaceOwnerCheck({ accountWorkspaceStore, accountStore })
proxyTokenStore.setOwnerCheck(workspaceOwnerCheck)
// LIN-3849: run controls are derived (owner AND a live runner key / queue token), not a per-user switch.
setRunControlsResolver(createRunControlsResolver({ ownerCheck: workspaceOwnerCheck, proxyTokenStore, dispatchTokenStore }))
// LIN-3421: what removing a workspace revokes for the removing account.
const workspaceRemovalRevoker = createWorkspaceRemovalRevoker({
  proxyTokenStore,
  dispatchTokenStore,
  taskShareStore,
  workspaceOwnerCheck,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id)
})

// Email magic-link sign-in (LIN-1892 S2). The transport exists exactly when
// email sign-in is available (lib/email-availability.js — the one predicate;
// this file reads none of the email variables itself, S2-4). Off by default
// on every server, whatever NODE_ENV is.
const emailTransport = createEmailTransport({ env: process.env })
const magicLinkStore = new MagicLinkStore({ collection: db.collection(MAGIC_LINK_COLLECTION) })
const emailLinkOrigin = resolveEmailLinkOrigin(process.env)
console.log(`Email sign-in: ${resolveEmailTransportKind(process.env) || 'off'}`)
const emailTransportRefusal = resolveEmailTransportRefusal(process.env)
if (emailTransportRefusal) console.warn(`Warning: ${emailTransportRefusal}`)
const emailLinkOriginWarning = resolveEmailLinkOriginWarning(process.env)
if (emailLinkOriginWarning) console.warn(`Warning: ${emailLinkOriginWarning}`)

// Durable owner-scoped Linear credential (LIN-1523, Session 1 of LIN-1501).
// Additive-only in this session: dual-written alongside the session-only
// credential (never instead of it) via persistOwnerCredential (OAuth
// acquisition) and the durable store's compare-and-set write (the Linear
// refresh path) at every rotation/acquisition site — ensureValidToken
// and handleTokenRefreshAndRetry below, the off-session refresh path
// (refreshOwnerWorkspaceToken), and both OAuth-callback branches
// (routes/auth.js). Its read path is the refresh point-read in
// `lib/workspace-token-refresh.js` (LIN-1524). `token` and `refreshToken` are
// stored only as encrypted envelopes (LIN-1522, LIN-4661; lib/credential-envelope.js).
const ownerCredentialsCollection = db.collection('owner-credentials')
const ownerCredentialStore = new OwnerCredentialStore({ collection: ownerCredentialsCollection })

// Durable, write-only Connection record (LIN-3127, Session 1 of LIN-2149).
// Dual-written alongside every existing binding/owner-credential write through
// the shared writeConnection helper; no read path wired yet (LIN-3124 owns the
// read cutover). No delete path this ticket — deletion is deferred whole to
// LIN-3124 (see the module doc + the recorded obligation on that ticket).
// Threaded into the flow-layer seams in a following change; instantiated here
// first, next to ownerCredentialStore.
const connectionsCollection = db.collection('connections')
const connectionStore = new ConnectionStore({ collection: connectionsCollection })

// LIN-4701 (D1-D3, D10 of plan-38a81de8): the account owns the workspace list. The one restore instance rebuilds a
// session's list from the account's live edges and the Connections its merge group holds, at the email sign-in
// confirm, after a merge confirm, and on a signed-in page navigation at most once a minute (mounted below, before
// the hydration middleware). Its Connection read comes from the reader module (createAccountReferentReader).
const workspaceRestore = createWorkspaceRestore({
  accountStore,
  accountWorkspaceStore,
  workspaceStore,
  readAccountReferents: createAccountReferentReader({
    connectionStore,
    resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id)
  })
})
// D10: an account with an email identity stays signed in when its last workspace goes (server.js's two emptied-list
// arms below, and the remove route); without one, those arms end the session as before.
const keepsSignedInWithoutWorkspaces = (session) => accountKeepsSessionWithoutWorkspaces(accountStore, session?.accountId)

// LIN-3285: the workspace OWNER's GitHub App installation token for a Linear- or
// Jira-bound workspace's PR-state reads. Built here, after `connectionStore` and
// before the eager `createCiWakeSweepRun` below (a later definition is a TDZ
// error at boot). `fetchImpl` and `now` are passed explicitly: the seam never
// falls back to a global. Injected into the session-side readers only; the
// worker proxy chat and the guest share page get none and stay anonymous.
const installationTokenFor = createInstallationTokenResolver({
  connectionStore,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
  getWorkspaceOwnerAccountId: (workspaceId) => accountWorkspaceStore.getWorkspaceOwnerAccountId(workspaceId, accountStore),
  workspaceOwnerCheck,
  fetchImpl: globalThis.fetch,
  now: Date.now
})

// Credential-lifecycle event log (LIN-2236, L5.1 of the LIN-2231 design):
// durable, append-only record of refresh_skip/refresh_fail/refresh_success/
// owner_mismatch_503/spend_intent events, so this survives Railway's rolling
// ~7-day log window the way lib/account-merge-log.js's narrower log already
// does for merges (LIN-2233). Threaded into resolveWorkspaceAccess and both
// human refresh entrants (ensureValidToken, handleTokenRefreshAndRetry)
// below — optional at every call site, so nothing regresses if it is ever
// omitted.
const credentialLifecycleEventsCollection = db.collection('credential-lifecycle-events')
const credentialLifecycleEventStore = new CredentialLifecycleEventStore({ collection: credentialLifecycleEventsCollection })

// Task-mode events (LIN-2942): append-only record of which ladder rung a person
// took a task on (copy / run this step / run the whole task), per account per
// task, for the milestone-5 funnel. A measurement, never a gate — run limits
// count dispatch rows, not these.
const taskModeEventsCollection = db.collection('task-mode-events')
const taskModeStore = new TaskModeStore({ collection: taskModeEventsCollection })

// Close-out events (LIN-3248, P3 of LIN-2949): an append-only record of a
// person's merge or their close-out press. Lifetime-retained, idempotent on
// urlKey + prUrl + headSha + by (lib/close-out-events-store.js).
const closeOutEventsStore = new CloseOutEventsStore({ collection: db.collection('close-out-events') })

// Durable observer-instance state (LIN-2129, P1-2 of the LIN-2114 observer-harness
// epic). One current, versioned state document per observer instance, advanced by
// a monotonic-rev compare-and-set (shaped on ownerCredentialStore's CAS above) —
// concurrent sweeps can never silently clobber each other's diagnosis. Written by
// the sweep (LIN-2131, P1-3); this store owns only identity/versioning/retention.
const observerStateCollection = db.collection('observer-state')
const observerStateStore = new ObserverStateStore({ collection: observerStateCollection })

// Consumer heartbeats (LIN-1952): one replaced doc per (urlKey, instanceId),
// 15 min expiry, cap 20 per workspace. Written by POST /api/dispatch/heartbeat
// and POST /api/proxy/runner/heartbeat, read by GET /api/proxy/heartbeats.
const consumerHeartbeatStore = new ConsumerHeartbeatStore({ collection: db.collection('consumer-heartbeats') })

// Read-only shadow action log (LIN-2132, P1-5): logs what the sweep's
// diagnosis WOULD have relayed, in the incumbent's own marker/comment
// vocabulary, to its OWN store — never a write into the live dispatch
// pipeline. See lib/observer-shadow-log.js's header for the P1 invariant
// and the vocabulary mapping.
const observerShadowLogCollection = db.collection('observer-shadow-log')
const observerShadowLogStore = new ObserverShadowLogStore({ collection: observerShadowLogCollection })

// Liveness alarm sink (LIN-3258, M21 option A): one durable row per
// dispatcher-silent / stopped-or-circular-wait incident. Written ONLY by the
// `liveness-alarm-sweep` job below and read back through GET /api/proxy/alarms
// — never an acting path.
const livenessAlarmStore = new LivenessAlarmStore({ collection: db.collection('liveness-alarms') })

// Deterministic observer sweep (LIN-2131, P1-3): this scheduler's first real
// consumer (see the `scheduler` construction comment above). `register()` alone
// arms nothing — `scheduler.start()` below (in the `app.listen` callback) is
// the only place ticks begin firing; this call is the whole production delta.
//
// Measured basis (research, HEAD 608230b7, one-workspace-per-tick round-robin
// against the live workspace's real fleet): 1.13s typical / 3.1s worst-case
// tick. `leaseMs: 30_000` gives 9.7x headroom over that worst case while
// staying comfortably under `intervalMs` — discharges LIN-2128's gate A.
//
// `Scheduler.register`'s `run` receives nothing (lib/scheduler.js:88) — no
// `now`, no lock — so this closure resolves its own `now` and roster index.
// Both `intervalMs` constants below MUST stay the same value: the round-robin
// index (`now / OBSERVER_SWEEP_INTERVAL_MS`) has to agree with the tick period
// itself, or two ticks inside one interval could select different workspaces
// and defeat the store's dedup no-op.
const OBSERVER_SWEEP_INTERVAL_MS = 60_000
const OBSERVER_SWEEP_LEASE_MS = 30_000
// The tick body itself lives in lib/observer-sweep.js (`createObserverSweepRun`)
// rather than as an anonymous closure here, so the roster read, its fail-soft,
// the round-robin selection and the deps object are reachable by unit tests —
// close-out ledger item 6, which observed that every green check was otherwise
// compatible with this closure never producing a correct sweep.
scheduler.register({
  name: 'observer-sweep',
  intervalMs: OBSERVER_SWEEP_INTERVAL_MS,
  leaseMs: OBSERVER_SWEEP_LEASE_MS,
  run: createObserverSweepRun({
    sessionsCollection,
    dispatchStore: dispatchQueueStore,
    agentStatusStore,
    observerStateStore,
    observerShadowLogStore,
    recordsStore,
    intervalMs: OBSERVER_SWEEP_INTERVAL_MS
  })
// `register()` is async and its seed write can fail; close-out ledger item 7.
// The job is added to the scheduler's map BEFORE that write is awaited
// (lib/scheduler.js:106), so on a rejection `start()` still arms a timer whose
// non-upsert CAS can never match the missing lock document — the sweep then
// never runs, for the life of the process, having thrown only an unhandled
// rejection at boot. Unhandled, that is a generic LIN-608 net line; this
// explicit catch is a purpose-written one that names the consequence, so the
// silent-never-runs state is diagnosable from the logs rather than inferred.
// Deliberately NOT `await`ed: this is an observability job, and a failed seed
// write must not abort the whole server's boot. This is the substrate's first
// caller, so the shape sets the precedent.
}).catch((err) => {
  console.error(`[observer-sweep] scheduler.register failed — the sweep will NOT run this boot: ${err.message}`)
})

// Cloud observer LLM judgement pass (LIN-2395, P2-1 of the LIN-2114
// observer-harness epic). A second, independently-scheduled job — it cannot
// live inside observer-sweep's own tick (that module's static-import test
// pins its imports to exactly four specifiers; see lib/observer-pass.js's
// own header). Reuses observerStateStore under a NEW instance key
// (`pass:v1:<urlKey>`, never a second store) and reads observer-sweep's
// already-written census read-only — no fourth fleet summary.
//
// Report-only: no relay write, no wake sink, no dispatch/kick authority.
// (The `observerAuthority` switch was removed in LIN-3848 — see
// lib/observer-pass.js's header.)
//
// Cadence: 15 minutes, the in-tree precedent for an infrequent job
// (credential-invariant-sweep below) — an LLM pass has no reason to run at
// the census sweep's free 60s cadence. leaseMs is 5 minutes, comfortably
// above a single small-context LLM call's worst case and well under
// intervalMs, mirroring that same precedent's 15min/5min ratio.
const OBSERVER_PASS_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes
const OBSERVER_PASS_LEASE_MS = 5 * 60 * 1000

// resolveUnattendedOpenRouterKey: thin server-env wrapper around the new
// consent-gated, env-free unattended resolver (lib/openrouter-key-resolver.js,
// LIN-2412) — observer-pass's sole unattended LLM consumer. Mirrors
// getWorkspaceOpenRouterKey's test-workspace short-circuit above for the same
// reason: a server/test-env concern outside the resolver's own injectable
// seam. Wired in below as the `getPaidEnvKey` deps-object key (renamed in
// meaning, not in name, so createObserverPassRun's destructuring is
// untouched) — it no longer reads an env var; it resolves a durable,
// consent-gated, per-account key via urlKey -> owning account, only ever
// falling through to the existing `llm-unavailable` degrade on any miss.
async function resolveUnattendedOpenRouterKey(urlKey) {
  if (process.env.NODE_ENV === 'test' && urlKey === 'test-workspace') {
    return null
  }
  return getUnattendedOpenRouterKey(
    { userPreferencesStore, sessionsCollection, accountWorkspaceStore, accountStore },
    { urlKey }
  )
}

scheduler.register({
  name: 'observer-pass',
  intervalMs: OBSERVER_PASS_INTERVAL_MS,
  leaseMs: OBSERVER_PASS_LEASE_MS,
  run: createObserverPassRun({
    sessionsCollection,
    dispatchStore: dispatchQueueStore,
    observerStateStore,
    workspacePreferencesStore,
    streamChatWithTools,
    getPaidEnvKey: resolveUnattendedOpenRouterKey,
    intervalMs: OBSERVER_PASS_INTERVAL_MS
  })
// Same discipline as observer-sweep's own registration above: not awaited
// (a failed seed write must not abort server boot), with a purpose-written
// catch so a silent-never-runs state is diagnosable rather than inferred.
}).catch((err) => {
  console.error(`[observer-pass] scheduler.register failed — the pass will NOT run this boot: ${err.message}`)
})

// Credential-lifecycle invariant sweep (LIN-2236, L5.4 of the LIN-2231
// design): "each (canonical account, workspace) pair with a live
// account↔workspace edge resolves to a durable owner-credentials record
// with a future expiry" — a startup/periodic assertion, logged loudly AND
// durably the moment it breaks, instead of surfacing six days later as a
// support incident (this design's own origin story). A much longer interval
// than the observer sweep above: this is a slow-changing invariant over
// account/credential state, not a fast-moving dispatch fleet census.
const CREDENTIAL_INVARIANT_SWEEP_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes
const CREDENTIAL_INVARIANT_SWEEP_LEASE_MS = 5 * 60 * 1000
scheduler.register({
  name: 'credential-invariant-sweep',
  intervalMs: CREDENTIAL_INVARIANT_SWEEP_INTERVAL_MS,
  leaseMs: CREDENTIAL_INVARIANT_SWEEP_LEASE_MS,
  run: createCredentialInvariantSweepRun({
    accountWorkspaceStore,
    accountStore,
    ownerCredentialStore,
    lifecycleEventStore: credentialLifecycleEventStore,
    sessionsCollection,
    // LIN-3124 PR3 (D3): connection rows + connection-keyed records, built in
    // the seam so the sweep imports no store.
    loadConnectionData: createSweepConnectionDataLoader({ connectionStore, ownerCredentialStore }),
  })
// Same discipline as observer-sweep's own registration above: not awaited
// (a failed seed write must not abort server boot), with a purpose-written
// catch so a silent-never-runs state is diagnosable rather than inferred.
}).catch((err) => {
  console.error(`[credential-invariant-sweep] scheduler.register failed — the sweep will NOT run this boot: ${err.message}`)
})

// Pricing conformance sweep (LIN-2384, repointed by LIN-4358): rates now come
// from the live OpenRouter catalog itself, so the sweep says out loud what can
// still go wrong — a catalog price gate the parser does not model, a model in
// use that prices to null, and a hand-kept choice list naming a model the
// catalog no longer lists. Interval matches CATALOG_CACHE_TTL_MS: no value
// polling faster than the catalog itself refreshes.
const PRICING_CONFORMANCE_SWEEP_INTERVAL_MS = CATALOG_CACHE_TTL_MS

// LIN-3882: the capability lookups (lib/openrouter.js supportsTools /
// isReasoningModel) read the catalog cache synchronously and never fetch, so every
// process warms it at boot and re-touches it on an unref'd interval. getModelCatalog
// only refreshes once the snapshot is older than the TTL, so the interval is half
// the TTL (a refresh lands within 1.5x TTL). Not under NODE_ENV=test: no live call.
if (process.env.NODE_ENV !== 'test') {
  getModelCatalog().catch(() => {})
  setInterval(() => { getModelCatalog().catch(() => {}) }, CATALOG_CACHE_TTL_MS / 2).unref()
} else {
  // LIN-4358: names, prices, tools and budgets are read from the catalog, so a test
  // server holds the pinned 8 Nov 2026 snapshot instead of making a live call.
  _seedCatalogFromBodyForTests(JSON.parse(readFileSync(new URL('./tests/fixtures/openrouter-models-2026-11-08.json', import.meta.url), 'utf8')))
}
const PRICING_CONFORMANCE_SWEEP_LEASE_MS = 15 * 60 * 1000
scheduler.register({
  name: 'pricing-conformance-sweep',
  intervalMs: PRICING_CONFORMANCE_SWEEP_INTERVAL_MS,
  leaseMs: PRICING_CONFORMANCE_SWEEP_LEASE_MS,
  run: createPricingConformanceSweepRun({
    getCatalog: getModelCatalog,
    getSeenModels,
    // The hand lists that remain (LIN-4358): choices, checked against the catalog each tick.
    getChoiceLists: () => ({
      SUGGESTED_MODEL_IDS,
      DISPATCH_MODEL_SUGGESTIONS,
      FREE_TIER_MODEL_IDS,
      DISPATCH_CLAUDE_ALIAS_MODELS: Object.values(DISPATCH_CLAUDE_ALIAS_MODELS).map(resolveWorkerModelId)
    })
  })
// Same discipline as the two sweeps above: not awaited (a failed seed write
// must not abort server boot), with a purpose-written catch so a
// silent-never-runs state is diagnosable rather than inferred.
}).catch((err) => {
  console.error(`[pricing-conformance-sweep] scheduler.register failed — the sweep will NOT run this boot: ${err.message}`)
})

// Liveness alarm sweep (LIN-3258, M21 option A): every 10 minutes per
// workspace with live dispatches. Rule S (dispatcher silent, using the live
// `getConsumerLastSeenAt` poll recency — NOT the enqueue-stamped
// `item.consumerLastSeenAt`) and Rule D2 (stopped or circular waits over
// dispatch rows). ALARM ONLY: it aborts nothing, re-dispatches nothing and
// messages no agent; the singleton write is its own `liveness-alarms` store.
const LIVENESS_ALARM_SWEEP_INTERVAL_MS = 10 * 60 * 1000
const LIVENESS_ALARM_SWEEP_LEASE_MS = 5 * 60 * 1000
scheduler.register({
  name: 'liveness-alarm-sweep',
  intervalMs: LIVENESS_ALARM_SWEEP_INTERVAL_MS,
  leaseMs: LIVENESS_ALARM_SWEEP_LEASE_MS,
  run: createLivenessAlarmSweepRun({
    dispatchStore: dispatchQueueStore,
    dispatchTokenStore,
    proxyTokenStore,
    agentStatusStore,
    alarmStore: livenessAlarmStore,
    intervalMs: LIVENESS_ALARM_SWEEP_INTERVAL_MS
  })
// Same discipline as the sweeps above: not awaited (a failed seed write must
// not abort server boot), with a purpose-written catch so a silent-never-runs
// state is diagnosable rather than inferred.
}).catch((err) => {
  console.error(`[liveness-alarm-sweep] scheduler.register failed — the sweep will NOT run this boot: ${err.message}`)
})

// CI wake sweep (LIN-3661): a worker parked `[pending]` on its PR's CI is never
// woken by anything else (CI is not a session), so this posts ONE follow-up to
// the parked worker's own lineage tail when the PR's checks finish. Tick-time
// inputs, no request session: workspaceId from the sessions collection,
// provider and call scope from resolveWorkspaceAccess, baseUrl from the
// canonical email link origin. The sweep is inert (and says so once) when that
// is unset.
const CI_WAKE_SWEEP_INTERVAL_MS = 5 * 60 * 1000
const CI_WAKE_SWEEP_LEASE_MS = 2 * 60 * 1000
const ciWakeBaseUrl = resolveEmailLinkOrigin(process.env)
if (!ciWakeBaseUrl) {
  console.warn('[ci-wake-sweep] no canonical link origin is configured: the sweep is registered but will post nothing')
}
scheduler.register({
  name: 'ci-wake-sweep',
  intervalMs: CI_WAKE_SWEEP_INTERVAL_MS,
  leaseMs: CI_WAKE_SWEEP_LEASE_MS,
  run: createCiWakeSweepRun({
    dispatchStore: dispatchQueueStore,
    agentStatusStore,
    proxyTokenStore,
    workspacePreferencesStore,
    ownerCheck: workspaceOwnerCheck,
    resolver: createTickWorkspaceResolver({
      sessionsCollection,
      resolveWorkspaceAccess,
      getProviderByName: (name) => getProviderForWorkspace({ provider: name })
    }),
    baseUrl: ciWakeBaseUrl,
    recordsStore,
    installationTokenFor
  })
// Same discipline as the sweeps above: not awaited, with a purpose-written catch.
}).catch((err) => {
  console.error(`[ci-wake-sweep] scheduler.register failed — the sweep will NOT run this boot: ${err.message}`)
})

// The leftover step (LIN-4373): an eligible build's terminal [done] resumes the build's
// own session through a `leftover` follow-up, and its parent wake is held until that
// row ends. ONE step for both feedback entrances (routes/proxy-runner.js, routes/dispatch.js);
// each binds its own request origin. The dispatch-token route has no workspace id, so it is
// resolved the ci-wake way (a session-derived resolver). The held wake's release, which has
// no request, mints its credential through the factory bound below, keyed on the lineage
// root's `dispatchedBy`, with the canonical link origin. Its wording is the step's own: the
// step binds it into the store as it is built (`setHeldWakeReleaseNote`, LIN-4455).
const leftoverStep = createLeftoverStep({
  dispatchStore: dispatchQueueStore,
  workspacePreferencesStore,
  proxyTokenStore,
  ownerCheck: workspaceOwnerCheck,
  haltReader: (urlKey) => workspaceHaltStore.getWorkspaceHalt(urlKey),
  resolveWorkspaceId: workspaceIdResolverFrom(createTickWorkspaceResolver({
    sessionsCollection,
    resolveWorkspaceAccess,
    getProviderByName: (name) => getProviderForWorkspace({ provider: name })
  }))
})
// LIN-4468: a held wake takes the resumed parent's stage, as an immediate wake does (lib/wake-credential.js).
dispatchQueueStore.setWakeCredentialProvisionerFactory(buildHeldWakeProvisionerFactory({
  proxyTokenStore,
  baseUrl: resolveEmailLinkOrigin(process.env),
  store: dispatchQueueStore
}))

// KPI daily rollup (LIN-3724, design LIN-3712): the scheduler is interval-only,
// so this ticks hourly and the job gates on a marker doc to make ONE full
// dispatch-history scan per UTC day (lib/kpi-daily-rollup.js). Its window scan
// is served by the deferred `{ dispatchedAt: 1, urlKey: 1 }` spec once the
// server's post-listen build has made it (LIN-3811, LIN-3865, see ROLLUP_HISTORY_INDEX).
const KPI_DAILY_ROLLUP_INTERVAL_MS = 60 * 60 * 1000
const KPI_DAILY_ROLLUP_LEASE_MS = 10 * 60 * 1000
scheduler.register({
  name: 'kpi-daily-rollup',
  intervalMs: KPI_DAILY_ROLLUP_INTERVAL_MS,
  leaseMs: KPI_DAILY_ROLLUP_LEASE_MS,
  run: createKpiDailyRollupRun({ dispatchHistory: dispatchHistoryCollection, rollup: kpiDailyRollupCollection })
// Same discipline as the sweeps above: not awaited, with a purpose-written catch.
}).catch((err) => {
  console.error(`[kpi-daily-rollup] scheduler.register failed — the rollup will NOT run this boot: ${err.message}`)
})

// =============================================================================
// Process-level safety net (LIN-608)
// =============================================================================
// On modern Node an unhandled promise rejection (or an uncaught exception) can
// terminate the process — on some hosts the next requests then get a
// generic error page until it restarts. Async route handlers that
// are invoked as `(req, res) => handleX(...)` are the main escape hatch: Express
// never awaits the returned promise, so a rejection there is "unhandled". We log
// it loudly (so failures surface) and keep the process alive rather than letting
// one bad request take down the whole server. Route-level errors are still routed
// to the Express error middleware below via `.catch(next)`; this is the backstop
// for anything that slips past that.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason)
})
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err)
})

// =============================================================================
// Express App Configuration
// =============================================================================
const app = express()

// LIN-4613: under HARBOUR_SIGN_IN=local (a Harbour on its own machine, lib/local-sign-in.js), above everything else:
// a request addressed to any host but localhost gets a 421 (no DNS rebinding to the owner), and a state-changing
// request from another site, another localhost port included, a 403. Off in every other mode: it only calls next().
app.use(createLocalRequestGuard({ enabled: localSignIn(process.env) }))

// Deploy healthcheck (LIN-1691). Must stay registered here, above the
// HTTPS-redirect middleware below: the deploy host's probe request may not
// carry x-forwarded-proto, and a 301 instead of a 200 would fail every
// deploy's healthcheck. Static and synchronous — no DB probe — because the
// top-level `await dbClient.connect()` / `await ensureIndexes(db)` above
// already gate this module from completing (and app.listen from opening)
// until the DB is genuinely ready. That wait covers the boot tier only
// (LIN-3811); deferred index state is logged, and pending specs are built in
// the background, after listen (LIN-3865), never probed here.
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' })
})

// Trust the reverse proxies for X-Forwarded-* headers (secure cookies, and
// req.ip for every per-address limiter). Railway is two hops: the socket peer
// and an edge hop, with X-Forwarded-For `<client>, <edge hop>`, so 1 made
// req.ip the rotating edge hop (LIN-4687, lib/client-address.js). The check
// logs once per process whether req.ip matches Railway's X-Real-IP.
if (isProduction(process.env)) {
  app.set('trust proxy', PROXY_HOPS)
  app.use(createClientAddressCheck())
}

// Force HTTPS in production by checking the X-Forwarded-Proto header
// (set by the reverse proxy)
app.use((req, res, next) => {
  if (isProduction(process.env) && req.headers['x-forwarded-proto'] !== 'https') {
    return res.redirect(301, `https://${req.hostname}${req.url}`)
  }
  next()
})

// HSTS for https requests in production (LIN-3692, for LIN-3643). After the
// redirect, so the 301 and /health (above it) never carry it.
app.use(hstsHeader())

// Browser libs from node_modules at their old URLs (LIN-3787), and the shared
// leaf modules from lib/ at /lib/* (LIN-4446, LIN-4471). Immediately
// before static so they keep its cache headers and skip defaultCacheControl().
app.use(createVendorAssetsRouter())
app.use(express.static(path.join(PACKAGE_ROOT, 'public')))
// Default Cache-Control: private, no-store for any response whose route set
// none (LIN-3692). After static so assets keep express.static's own header.
app.use(defaultCacheControl())
// CSP / frame-ancestors for every HTML response (LIN-3420). After static so
// assets are untouched, before the session so even early error pages carry it.
app.use(securityHeaders())
app.use(express.urlencoded({ extended: false }))
// LIN-4024: the seeded Home measure posts a ~3,700-task workspace to the test seed route in one body. Under
// test routes only (NODE_ENV=test and HARBOUR_TEST_ROUTES=1, LIN-4679) that route takes the larger body; every other
// route keeps the 250kb limit.
if (testRoutesEnabled(process.env)) app.use('/test/set-local-session', express.json({ limit: '4mb' }))
// LIN-4658: a Jira seed past the 2,000 in-progress cap is about 1 MB; the test seam alone takes it.
if (testRoutesEnabled(process.env)) app.use('/test/set-jira-session', express.json({ limit: '4mb' }))
app.use(express.json({ limit: '250kb' }))

// Session middleware configuration: no resave, no session until something is
// stored, secure cookies in production, sameSite 'lax'. The options object
// comes from lib/session-options.js so the email login-CSRF tests run real
// express-session with exactly these options (LIN-1892 S2-2).
app.use(session(createSessionOptions({ store: sessionStore, secret: process.env.SESSION_SECRET })))

// LIN-4701 (D3): reconcile a signed-in session's workspace list with its account on a page navigation, at most once a
// minute, BEFORE hydration so a restored connection-backed entry is hydrated on this same request.
app.use(workspaceRestore.reconcileMiddleware())

// LIN-4696: a session entry naming a provider Harbour no longer registers (a removed provider's leftover) leaves the
// session as lost, before hydration and before any route, so its stored credential is never handed to another
// provider. lib/workspace.js dropUnregisteredProviderEntries.
app.use(function refuseUnregisteredProviders(req, _res, next) {
  try {
    if (req.session) dropUnregisteredProviderEntries(req.session)
  } catch (err) {
    console.error('[workspace] unregistered-provider guard failed:', err?.name || 'Error')
  }
  next()
})

// LIN-3124 PR2 (D1): one batched hydration read of the session's
// connection-backed Connections, AFTER the session middleware. Legacy-only
// sessions do zero reads. The side-table is written here and read by the
// accessors in `lib/workspace.js` (PR3's read cutover).
app.use(createHydrationMiddleware({
  connectionStore,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id)
}))

// LIN-4567: every public page (the shared error and sign-in pages, Library, Privacy …) draws the public frame for this
// request's viewer, read from its session through one seam (lib/components/frame.js frameViewerContext), after the
// session and its hydration so the session is the one the routes see.
app.use(frameViewerContext)

// =============================================================================
// Test Mode Setup
// =============================================================================
// The session-forging /test/* routes mount only on an explicit flag, not on
// NODE_ENV=test alone (LIN-4679): lib/deployment-mode.js testRoutesEnabled.
if (testRoutesEnabled(process.env)) {
  // LIN-4613: imported only here, so a server without test routes never loads routes/test.js or the
  // tests/fixtures harnesses it imports; the published package ships no tests/.
  const { createTestRoutes, installTestTokenLinearTransport } = await import('./routes/test.js')
  // LIN-3798: the fake `test-token` never leaves the process (routes/test.js).
  installTestTokenLinearTransport()
  // dispatchHistoryCollection/proxyEventsCollection/resetKpiCache (LIN-3002):
  // additive, test-only seam so a spec can inject a rejecting aggregate() on
  // the exact two collections /kpis' loaders read, without touching /kpis'
  // own route logic. See routes/test.js's kpis-fail-next-aggregate handler.
  app.use(createTestRoutes({ dispatchQueueStore, dispatchTokenStore, freeTierStore, userPreferencesStore, workspacePreferencesStore, modelRoutingStore, customPromptsStore, collectiveCharactersStore, collectivePresetsStore, dispatchPresetsStore, proxyTokenStore, proxyEventStore, agentStatusStore, observationSessionsStore, sessionsFeedCache, runSummaryCacheStore, sessionSummaryCacheStore, reportHistoryStore, shipBiscuitHistoryStore, savedChatStore, localStore, recordsStore, getWorkspaceAccessToken, accountStore, accountWorkspaceStore, ownerCredentialStore, connectionStore, clearWorkspaceIssuesMemo, resetKeyState: (ctx) => keyState.resetKey(ctx), observerStateStore, dispatchHistoryCollection, proxyEventsCollection, resetKpiCache: (mode) => kpiPage.reset(mode), workspaceHaltStore, emailTransport: emailTransport?.kind === 'capture' ? emailTransport : null, commentDedupe, taskModeStore, taskShareCollection: db.collection('task_share_links'), kpiDailyRollupCollection, clearWorkspaceKpis: (urlKey) => workspaceKpisCache.clear({ urlKey }), workspaceStore }))
}

// =============================================================================
// OpenRouter Source Helper
// =============================================================================

/**
 * Determines the source of the OpenRouter API key for the current request.
 * Priority: user OAuth key > server env key > free tier key (or the test-only
 * session flag) > null. The rule lives in lib/chat-request.js (LIN-3658); this
 * stays a function because many route factories receive it by injection.
 *
 * @param {Object} req - Express request object
 * @returns {'oauth'|'env'|'free'|null} The source of the API key
 */
function getOpenRouterSource(req) {
  return resolveOpenRouterSource({ sessionApiKey: req.session.openRouterApiKey, sessionFreeTierFlag: req.session.freeTierEnabled });
}

// =============================================================================
// PAT (Personal Access Token) Auto-Login Middleware
// =============================================================================
// When LINEAR_ACCESS_TOKEN is set and the user has no session, auto-create one.
// Local development only: production refuses to boot with the token set (LIN-4073).

// LIN-3382 (S1.2 of LIN-2954): the ONE urlKey resolver every workspace-creation
// path asks for a workspace key. Built once here, ABOVE the PAT middleware, and
// injected at every mount (createEnsurePATSession, the provider auth loop,
// createWorkspaceRoutes, createHeldConnectionRoutes);
// no router builds its own default, because a default could not refuse. The
// holder reads are STRICT (a store failure throws, so the arm answers the 503
// retry page instead of reading "no holders"); the dry-run builds the same
// finder non-strict. scripts/dry-run-urlkey-duplicates.mjs shares the finder.
const urlKeyHolderFinder = createUrlKeyHolderFinder({
  readReferents: createReferentHolderReader({ connectionStore, strict: true }),
  ownerCredentialStore,
  proxyTokenStore,
  dispatchTokenStore,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
  strict: true
})
const resolveWorkspaceUrlKey = createWorkspaceUrlKeyResolver({
  findUrlKeyHolders: (urlKey) => urlKeyHolderFinder.findUrlKeyHolders(urlKey),
  listAccountsForWorkspace: (workspaceId) => accountWorkspaceStore.listAccountsForWorkspace(workspaceId),
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
  findAccountByIdentity: (provider, scope) => accountStore.findAccountByIdentity(provider, scope)
})

app.use(createEnsurePATSession({ accountStore, accountWorkspaceStore, resolveWorkspaceUrlKey, workspaceStore }));

// LIN-4613: under HARBOUR_SIGN_IN=local, a signed-out visitor is signed in to the one owner account, beside PAT
// auto-login and above the gate, but only on a GET or HEAD the browser does not mark as from another site
// (lib/local-sign-in.js mayStartLocalSession). Its first workspace is made by the local-workspace create route's own
// code (addLocalWorkspace, routes/workspace.js). Off in every other mode: it only calls next().
app.use(createEnsureLocalSession({ enabled: localSignIn(process.env), accountStore, accountWorkspaceStore, workspaceRestore, userPreferencesStore, resolveWorkspaceUrlKey, addLocalWorkspace, workspaceStore, localStore }));

// LIN-4683: default-deny for signed-out requests. A request with no signed-in session goes on only
// if the one public list (lib/public-routes.js, also the signed-out route census's table) names its
// method and path; any other gets the JSON 401 (API path) or the redirect to / that
// workspaceFromUrl gives. Every route and root layer below is behind it. It needs the session, so
// the layers above it (static, parsers, session, hydration, PAT) run first: they are pinned in
// tests/unit/lib/signed-out-routes.js (PRE_GATE_LAYERS), so a new one fails the census.
app.use(signedOutGate)

// =============================================================================
// Token Refresh Middleware
// =============================================================================
// Automatically refreshes access tokens before they expire (5-minute buffer).
// Simplified approach: concurrent requests may both refresh, but this is harmless.

/**
 * Which exchange spends THIS provider's rotating refresh token (LIN-1887).
 *
 * An explicit map, not a default: routing an unknown provider to Linear's
 * exchange is the exact defect the declared-strategy dispatch exists to make
 * impossible, so a provider with no entry gets `null` and both dispatches
 * degrade to the non-destructive re-link response instead of spending a
 * credential at the wrong company's endpoint.
 *
 * Keyed on the NORMALIZED provider name, so legacy providerless workspaces
 * (which normalize to `linear`) keep Linear's exchange.
 */
const REFRESH_EXCHANGES = {
  linear: refreshAccessToken,
  jira: refreshJiraAccessToken,
}
function refreshExchangeFor(provider) {
  return REFRESH_EXCHANGES[provider] || null
}

/**
 * Render the non-destructive "reconnect this source" response — the shared
 * terminal for every refresh path that must NOT remove the workspace
 * (LIN-1887 Steps 1/7, G3). The copy and action link are provider- and
 * auth-shape-parameterised in lib/refresh-strategy.js; a `local` workspace must
 * never be told to reconnect Jira.
 *
 * LIN-4672: `sendUnreadableCredentialNotice` is the same response for one cause: the active binding's stored
 * credential is missing or does not open. It says so and signs in again at the provider, instead of pointing back
 * into the failing workspace. (A separate function, not a parameter: `sendRelinkNotice`'s text is a slice anchor.)
 */
function sendRelinkNotice(workspace, res) {
  return sendNotice(relinkNotice(workspace), res)
}

function sendUnreadableCredentialNotice(workspace, res) {
  return sendNotice(relinkNotice(workspace, { cause: RELINK_CAUSE.NO_READABLE_CREDENTIAL }), res)
}

// The one renderer both notices share: the error page plus a 401.
function sendNotice(notice, res) {
  const html = renderErrorPage(notice.title, notice.message, {
    action: notice.action,
    actionUrl: notice.actionUrl
  })
  return res.status(401).send(html)
}

/**
 * Middleware to ensure access token is valid before each authenticated request.
 * Automatically refreshes token if it's expired or about to expire (5-minute buffer).
 * Works with multi-workspace sessions - refreshes active workspace token only.
 */
async function ensureValidToken(req, res, next) {
  const workspace = getActiveWorkspace(req.session)
  if (!workspace) return next()

  // PAT tokens never expire — skip refresh
  if (workspace.isPAT) return next()

  // LIN-1887 Step 1: ONE provider-declared strategy, read by BOTH refresh
  // dispatches (this one and handleUnauthorizedError's ladder). See
  // lib/refresh-strategy.js for why the two had to converge — "everything that
  // isn't github-family goes to Linear's exchange" is the shape that deleted
  // every GitHub board workspace within an hour (LIN-1499) and would have
  // deleted every Jira one (LIN-1885).
  const declaration = refreshDeclarationFor(workspace)
  const provider = normalizeProvider(workspace)
  const exchange = refreshExchangeFor(provider)
  // LIN-3124 PR3 (D2/D5): a connection-backed active workspace refreshes
  // through the Connection, not the legacy session/durable path, and its
  // LIN-2097 gate is keyed on the connection.
  const connectionId = activeConnectionIdForWorkspace(workspace)

  // LIN-4672: the request gate. A connection-backed Linear or Jira binding whose Connection credential does not open
  // is hydrated WITHOUT a token on every request, and its expiry (not sealed) still reads in the future. Without this,
  // Jira fails inside its provider client with a plain error and every page draws the generic upstream page; Linear
  // only reaches the 401 ladder because Linear answers a request with no token with a 401. So ask, once, when the
  // token is absent (an in-memory test: a healthy request pays no store read):
  //   - nothing usable or renewable stored -> the credential notice, here, before any route runs;
  //   - the refresh record reads (only the Connection's mirror does not) -> an absent token counts as needing a
  //     refresh, which re-mints the mirror (today `undefined - now` is NaN, so nothing would ever repair it);
  //   - unknown (a read failed, or the Connection is not this owner's) -> as before.
  let tokenAbsentButRenewable = false;
  if (connectionId && declaration.strategy === REFRESH_STRATEGY.OAUTH_REFRESH && !getWorkspaceToken(workspace)) {
    const readability = await credentialReadability(workspace, req.session.accountId);
    if (readability === 'unreadable') {
      console.error(`No readable stored credential for workspace ${workspace.id} (provider=${provider}); showing the re-link notice`);
      return sendUnreadableCredentialNotice(workspace, res);
    }
    tokenAbsentButRenewable = readability === 'readable';
  }

  // Check if token needs refresh (5-minute buffer)
  const needsTokenRefresh = tokenAbsentButRenewable || getWorkspaceTokenExpiry(workspace) - Date.now() < TOKEN_REFRESH_BUFFER_MS
  if (!needsTokenRefresh) return next()

  // `none` is the fail-safe: no refresh, and — the part that makes it a genuine
  // fail-safe rather than a delay — no removal, no eviction, no session
  // teardown. An `oauth-refresh` provider with no wired exchange degrades to the
  // same place rather than spending its refresh token at the wrong endpoint.
  if (declaration.strategy === REFRESH_STRATEGY.NONE || (declaration.strategy === REFRESH_STRATEGY.OAUTH_REFRESH && !exchange)) {
    if (declaration.strategy !== REFRESH_STRATEGY.NONE) {
      console.error(`No refresh exchange wired for provider ${provider} — treating as non-refreshable`)
    }
    return sendRelinkNotice(workspace, res)
  }

  // LIN-2110: bound the OAuth-exchange branch below the same way
  // refresh-on-resolve already is (LIN-2097's refreshOnResolveGate,
  // instantiated further down this file — safe to reference here since this
  // function only ever RUNS per-request, long after module load completes).
  // A byte-identical exchange freezes the durable record's own recorded
  // expiry (doOwnerRefresh, lib/workspace-token-refresh.js), which otherwise
  // re-triggers `needsTokenRefresh` above on every subsequent request with no
  // exit — one OAuth round-trip per request instead of ~once per cooldown
  // window. Never applies to REMINT (GitHub-family re-mint from the App
  // JWT + installationId never returns byte-identical bytes the way a
  // rotating-refresh-token exchange can) — only the OAUTH_REFRESH arm below
  // is exposed to the freeze this gates.
  //
  // Gated on the DURABLE record's own token — what the exchange below is
  // actually about to re-spend — not the session mirror, matching
  // resolveWorkspaceAccess's own staleFingerprint precedent (its
  // `!selected.token && ownerAccountId !== UNSCOPED` branch, further down
  // this file — deliberately not cited by line number, which drifts) exactly,
  // so the same credential identity can never be throttled by one site and
  // not the other.
  if (declaration.strategy !== REFRESH_STRATEGY.REMINT) {
    if (connectionId) {
      // Connection-keyed gate (D5): one budget per connection.
      if (!(await connectionAccess.connectionRefreshGateAllows(connectionId, provider, req.session.accountId, workspace.urlKey))) {
        return next()
      }
    } else {
      const staleRecord = await ownerCredentialStore.get(req.session.accountId, workspace.urlKey, provider)
      const staleFingerprint = staleRecord?.token ? fingerprintCredential(staleRecord.token) : null
      if (!refreshOnResolveGate.shouldAttempt(`${req.session.accountId}:${workspace.urlKey}`, staleFingerprint)) {
        // Suppressed: no refresh, no teardown, keep the current (possibly
        // frozen-expiry) token in place and let the existing 401 retry/liveness
        // ladder (handleUnauthorizedError) handle an actual failure — the same
        // fail-safe shape as the `NONE` strategy above, just reached from a
        // cooldown instead of a declared non-refreshable provider. Recorded via
        // the same REFRESH_SKIP lifecycle event LIN-2236 already emits from the
        // sibling gate, so both suppression sites are visible through one kind.
        credentialLifecycleEventStore.recordEvent({
          accountId: req.session.accountId, urlKey: workspace.urlKey, provider,
          kind: CREDENTIAL_LIFECYCLE_EVENT_KINDS.REFRESH_SKIP,
          detail: { branch: 'ensure-valid-token-cooldown-gate' }
        }).catch(err => console.error('Failed to record credential-lifecycle event:', err));
        return next()
      }
    }
  }

  try {
    // Provider-aware refresh / re-mint seam (LIN-712, widened to the GitHub board
    // provider in LIN-1499 Phase 1/D2, since removed by LIN-4696). GitHub App installation tokens carry NO
    // refresh_token — they are RE-MINTED from the App JWT + installationId — so
    // a GitHub-family workspace must NOT be routed through Linear's refresh
    // endpoint. Before this widening, a board workspace fell to the
    // `else` below and called refreshAccessToken(undefined), which throws into
    // the catch and destroys the workspace/session — every board
    // workspace was deleted within ~1h of creation, guaranteed. Branch on
    // provider: GitHub-family re-mints via the provider seam; everything else
    // (Linear, and the legacy undefined-provider default) keeps the
    // refresh_token exchange below, byte-for-byte unchanged. (PAT/local never
    // reach here — PAT is skipped above and local carries a MAX expiry, so
    // needsTokenRefresh stays false.) Switching GitHub-family providers to a
    // real ~1h expiry means those bindings flow through this middleware for
    // the first time — that is intended, not a regression.
    if (declaration.strategy === REFRESH_STRATEGY.REMINT && !connectionId) {
      await remintActiveCredential(workspace, getProviderForWorkspace(workspace))
    } else if (declaration.strategy === REFRESH_STRATEGY.REMINT) {
      // LIN-3124 PR3 (D7): a connection-backed remint kind re-mints through
      // the Connection. remintActiveCredential refuses connection-backed
      // bindings by design, so this arm takes it instead.
      const refreshed = await connectionAccess.refreshConnectionForWorkspace({ _id: connectionId, provider }, req.session.accountId, workspace.urlKey)
      if (!refreshed) throw new Error(`No connection credential to re-mint for workspace ${workspace.id}`)
      // Review blocker 2: the rest of this request uses the re-minted token.
      rehydrateAfterRefresh(workspace, refreshed)
    } else if (connectionId) {
      // LIN-3124 PR3 (D7/D9): refresh-token kinds rotate through the
      // connection-keyed durable record + Connection mirror. No session mirror
      // is written (the Connection is the credential home).
      // Review blocker 4: the connection-keyed gate was already consulted
      // above, so this is the UNGATED refresh (one gate per attempt), and a
      // definitive revocation propagates to the catch below.
      const refreshed = await connectionAccess.refreshConnectionUngated(connectionId, req.session.accountId)
      if (!refreshed) throw new Error(`No connection credential to refresh workspace ${workspace.id}`)
      rehydrateAfterRefresh(workspace, refreshed)
    } else {
      // LIN-1524: Linear's rotating credential lives ONLY in the durable
      // store now — `workspace.refreshToken` is never written anymore, so it
      // is read from there instead. A miss (no durable record, or one with no
      // refreshToken) is a deliberate, explicit failure — not a silent
      // no-op — so it falls into the SAME catch below that a real
      // `refreshAccessToken` failure always has: remove the workspace, evict,
      // possibly destroy the session. This is the read-side of close-out
      // Finding #4's legacy no-`accountId` session (a guaranteed durable
      // read-miss, since `store.get` fails closed on a missing accountId) —
      // it degrades to exactly today's pre-cutover failure mode, not a new one.
      // LIN-1546: route the Linear rotation through the shared single-flight
      // seam (durable read + refresh + CAS write + race re-read), so this
      // proactive-human refresh COALESCES with a concurrent headless or
      // reactive-401 refresh for the same owner+workspace instead of racing to
      // spend the same rotating token — and a race loser converges on the
      // winner's healthy token rather than surfacing a spurious EXPIRED that the
      // catch below would honour with a durable delete (LIN-1545). A `null`
      // return is the same explicit "no durable credential to refresh" failure
      // as before — a deliberate miss, not a silent no-op — thrown into the SAME
      // catch below that a real refresh failure has always fallen into.
      const refreshed = await refreshOwnerCredential({
        ownerAccountId: req.session.accountId,
        urlKey: workspace.urlKey,
        provider,
        refreshAccessToken: exchange,
        store: ownerCredentialStore,
        lifecycleEventStore: credentialLifecycleEventStore
      })
      if (!refreshed) {
        throw new Error(`No durable ${provider} credential to refresh workspace ${workspace.id}`)
      }
      // Session-side mirror ONLY (accessToken/tokenExpiresAt), kept OUTSIDE the
      // shared seam — this mutates THIS request's own session workspace, which
      // the seam must never touch. The durable rotation already landed inside
      // the seam; refreshToken stays durable-store-only (LIN-1524), never
      // mirrored back into the session.
      applyAccessTokenToWorkspace(workspace, refreshed.token, refreshed.expiresAt)
    }

    await saveSession(req.session)
    // LIN-1887 Step 10: the elapsed-time refresh monitor keys on the LOG STRING
    // `Token refreshed for workspace`, never on this line number — Step 1 edits
    // the function directly above it, so the number moves. `provider=` is
    // appended (never interpolated into the keyed prefix) so the monitor can
    // filter to Jira workspaces without a second log site.
    console.log(`Token refreshed for workspace ${workspace.id} (provider=${provider})`)
    next()
  } catch (error) {
    const ref = errorReference()
    console.error(`Token refresh failed for workspace ${workspace.id}:`, error, `[ref ${ref}]`)
    // LIN-3775: the ref is minted first in the catch (only a failure mints one) and
    // is both the last console.error argument and the error page's Reference row.

    // LIN-1545 (S1): a TRANSIENT refresh blip (a Linear 5xx / network drop /
    // malformed response → TokenRefreshError NETWORK/INVALID/UNKNOWN) must NOT
    // tear down the workspace or delete the shared durable credential every
    // headless worker on it reads — doing so flips the whole tree to
    // WORKSPACE_NOT_CONNECTED off one blip. Fail only THIS request, retryably,
    // and leave the credential, the workspace, and the session untouched.
    if (isTransientRefreshFailure(error)) {
      return res.status(503).send(renderSourceErrorPage(error, workspace, { ref, relink: relinkNotice }))
    }

    // LIN-4672: a refresh that found NO credential to refresh (the plain `No durable ...` / `No connection credential
    // ...` throws above, a null from a refresh that had nothing to read) is not a revocation and says nothing about
    // what the provider granted: the stored credential is missing or does not open (LIN-4661). Ask the stores, not the
    // message. Unreadable -> the credential notice, workspace and session kept, nothing deleted, instead of removing
    // the workspace below. A readable store, a failed read or a revocation falls through to the old handling.
    if (declaration.strategy === REFRESH_STRATEGY.OAUTH_REFRESH && !isDefinitiveRevocation(error)
      && await credentialReadability(workspace, req.session.accountId) === 'unreadable') {
      return sendUnreadableCredentialNotice(workspace, res)
    }

    // LIN-1887 Step 1: a failed refresh may only tear the workspace down for a
    // provider that DECLARES it. Linear (and legacy-providerless) still remove the
    // workspace here, but (LIN-4672) only when the store reads readable or the read
    // failed ('unknown'): a store the guard above found unreadable never reaches this
    // line, it got the credential notice. Jira does not: a Jira binding is one
    // binding on an otherwise multi-provider workspace, so removing the
    // workspace over it deletes the co-resident Linear binding too — the same
    // user-visible outcome F1/G1 exist to prevent, reached from the other end.
    // This is the proactive twin of the rule handleUnauthorizedError's Jira
    // branch has stated since LIN-1885; the rationale never depended on which
    // dispatch was asking.
    // LIN-1887 close-out F2: "non-destructive" is a claim about the WORKSPACE,
    // not a reason to keep a credential its issuer has already revoked. The two
    // decisions were fused by this branch's POSITION — it returns before the
    // durable delete below — so an `invalid_grant` rendered the re-link page and
    // left the dead Atlassian refresh token sitting in its partition until the
    // human re-linked, unlinked, or deleted the workspace: in plaintext, against
    // LIN-1522's stated posture for this collection, and re-spent on a doomed
    // Atlassian round-trip at every subsequent expiry. Deleting the ROUTED
    // partition (`provider`, not `workspace.provider` — same reasoning as N2's
    // delete below) revokes exactly the dead credential and nothing else, which
    // is what the partitioning was built to make safe: the co-resident Linear
    // record, both bindings, the workspace and the session all survive. Gated on
    // the same LIN-1545 (S1) predicate as the destructive arm, so the two can
    // never diverge — a transient blip has already returned above, and a
    // non-TokenRefreshError (e.g. a post-refresh save failure) must still not
    // delete a record that may have just rotated successfully.
    if (!declaration.destructiveOnFailure) {
      if (isDefinitiveRevocation(error)) {
        await ownerCredentialStore.delete(req.session.accountId, workspace.urlKey, provider)
        // LIN-3124 PR2 (D4, definitive revocation): revoke the connection-backed
        // credential too. Inert for a legacy workspace (no connection-backed binding).
        // Review blocker 3: revoke ONLY the active connection-backed binding — a
        // legacy binding's revocation must never reach a connection-backed sibling.
        if (connectionId) await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace, provider, scope: workspace.activeBinding.scope, mode: 'revoke', evict: evictReferentFor(req.session.accountId) })
      }
      return sendRelinkNotice(workspace, res)
    }

    // LIN-1507: capture accountId BEFORE any session mutation below — destroy()
    // (the remaining===0 arm) wipes it, and LIN-1524 close-out Finding #1 needs
    // it in BOTH arms, not just the destroy one.
    const accountId = req.session.accountId

    // Remove failed workspace
    // LIN-4700: 'lost', not 'removed': the credential failed, the person did not remove it, so the edge stays live.
    const remaining = removeWorkspace(req.session, workspace.id, 'lost')

    // LIN-1524 close-out Finding #1: this failed workspace's durable credential
    // must not outlive its session-side removal — `workspace` is gone from
    // session.workspaces after removeWorkspace above regardless of `remaining`,
    // so the durable delete belongs here, before the branch, not only in the
    // destroy arm below.
    // LIN-1545 (S1): but only a DEFINITIVE revocation (invalid_grant → EXPIRED)
    // may delete it. A non-TokenRefreshError that reaches here (the
    // `No durable Linear credential` throw above when the store reads readable or the
    // read failed, since LIN-4672 sends an unreadable store to the credential notice
    // before this point; or a post-refresh rotate/save failure) still removes the
    // now-unusable workspace, but must
    // not delete a durable record that is either already absent or was just
    // successfully rotated — preserving pre-cutover self-heal-on-re-login.
    // LIN-1887 N2: PER-PARTITION, and the partition is the one that was ROUTED
    // (`provider`), not `workspace.provider` — under Step 1's dispatch a
    // co-resident workspace can route a refresh for a provider that is not the
    // active one. Deleting the wrong partition would revoke a healthy credential
    // and leave the dead one in place.
    if (isDefinitiveRevocation(error)) {
      await ownerCredentialStore.delete(accountId, workspace.urlKey, provider)
      // LIN-3619: this arm removed the workspace (removeWorkspace above), so the
      // proxy/dispatch tokens and /t/ links this account made for it die too, as
      // on a voluntary removal (LIN-3421). Only here: the non-destructive arm
      // above keeps the workspace, and a transient blip returned earlier.
      await workspaceRemovalRevoker.revoke({ urlKey: workspace.urlKey, workspaceId: workspace.id, accountId })
      // LIN-3124 PR2 (D4, definitive revocation).
      // Review blocker 3 (see above).
      if (connectionId) await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace, provider, scope: workspace.activeBinding.scope, mode: 'revoke', evict: evictReferentFor(accountId) })
    }

    // LIN-1518: hoisted above the branch for exactly the reason the durable
    // delete above was — `workspace` is gone from session.workspaces after
    // removeWorkspace regardless of `remaining`, so its cached token must be
    // evicted in BOTH arms. This previously sat inside the destroy arm only,
    // so a remove-one-of-many refresh failure left the cache serving that
    // workspace for up to the full TTL. Not a revocation leak — the token is
    // dead (it just failed refresh), so what leaks is an honesty regression
    // against LIN-1506: resolveWorkspaceAccess answers `{ reason: 'ok',
    // token: <dead> }` where the taxonomy would otherwise give a real reason.
    // Deliberately NOT gated on isDefinitiveRevocation: eviction tracks the
    // session-side removal, which happens on every non-transient failure that
    // reaches here, not just a definitively-revoked one.
    evictWorkspaceTokenPair(evictWorkspaceToken, workspace.urlKey, accountId)

    if (remaining > 0) {
      // Switch to another workspace
      await saveSession(req.session)
      return res.redirect('/')
    }

    // LIN-4701 (D10): an email account stays signed in, on /account.
    if (await keepsSignedInWithoutWorkspaces(req.session)) {
      await saveSession(req.session)
      return res.redirect('/account')
    }

    // No workspaces left, destroy session.
    req.session.destroy(() => res.redirect('/'))
  }
}

// Apply middleware to all routes except auth and logout
// Note: workspace routes need token refresh too (they access Linear API)
// The exempt set is `isAuthExemptPath` (public pages too), shared with PAT auto-login (LIN-3346).
app.use((req, res, next) => {
  if (isAuthExemptPath(req.path)) {
    return next();
  }
  ensureValidToken(req, res, next);
});

// LIN-3774: bring every secondary connection-backed GitHub-family token of the
// workspace this request NAMES up to date before any route reads it. The
// dashboard re-mints in fetchAndPrepareProjects, but the task page, task edit and
// chat, the issue PATCH, the settings refresh button and dispatch all
// read a secondary credential through the session side-table and would otherwise
// send an installation token that expired an hour after the last re-mint. Runs
// after hydration and ensureValidToken (which fill/refresh the side-table) and
// before any route mount. Never blocks or fails the request: a failed re-mint
// leaves the token as it was and the reactive path takes over. No-op (an
// in-memory expiry compare) unless a secondary token is inside the buffer.
app.use('/workspace/:urlKey', async (req, res, next) => {
  try {
    const workspace = getWorkspaceByUrlKey(req.session, req.params.urlKey)
    if (workspace && req.session?.accountId) {
      await secondaryRemint.ensureFreshAll(workspace, req.session.accountId)
    }
  } catch (error) {
    console.error('Secondary binding freshness step failed (continuing):', error)
  }
  next()
})

// =============================================================================
// Route Mounting
// =============================================================================
// Mount extracted route modules
// LIN-561: mount every registered provider's auth router, not just Linear's.
// LIN-675: server.js (the composition root) owns which router serves which
// provider, via routes/provider-auth-routers.js — providers no longer expose
// getAuthRouter, so lib/ never imports routes/. A provider with no login flow
// (`local`) yields null and is skipped; a provider missing from the helper's
// table throws at boot.
// LIN-2010: the barrel moved `local` from 2nd to last in registration order;
// the relative order of `github`/`jira` (mount order) is unchanged.
// LIN-3125 Phase 3 (C1): the owner-scoped held reader, bound to the store here
// (the reader module owns the `readConnectionsByAccountPrefix` call; the flow
// and the picker route receive only this function). The shared factory keeps
// the production wiring and the tests on the exact same construction.
const listAuthorizedAccountConnectionsFor = createAuthorizedAccountConnectionReader({ connectionStore })

for (const provider of getAllProviders()) {
  const authRouter = createProviderAuthRouter(provider, { userPreferencesStore, accountStore, accountWorkspaceStore, evictWorkspaceToken, ownerCredentialStore, accountMergeLogStore, connectionStore, listAuthorizedAccountConnections: listAuthorizedAccountConnectionsFor, connectionBackedWritesEnabled, resolveWorkspaceUrlKey, workspaceStore, linkLimiter: jiraLinkLimiter })
  if (authRouter) app.use(authRouter)
}
// LIN-2304: the merge confirm/decline routes are shared across every
// provider's conflict-offer flow — mounted exactly ONCE here, never
// per-provider (every provider router mounts at root too, so a per-provider
// registration of these same paths would be shadowed by whichever router
// mounts first).
app.use(createAccountMergeRoutes({ accountStore, accountWorkspaceStore, ownerCredentialStore, accountMergeLogStore, userPreferencesStore, connectionStore, workspaceStore, workspaceRestore }))
// LIN-1892 S2: the email magic-link door. Every route 503s when emailTransport is null.
app.use(createEmailAuthRoutes({ accountStore, accountWorkspaceStore, workspaceRestore, ownerCredentialStore, connectionStore, evictWorkspaceToken, revokeWorkspaceArtifacts: (args) => workspaceRemovalRevoker.revoke(args), userPreferencesStore, magicLinkStore, transport: emailTransport, linkOrigin: emailLinkOrigin, promptStep: resolvePromptStepMode(process.env), sendLimiter: emailSendLimiter }))
app.use(createWorkspaceRoutes({ localStore, accountStore, accountWorkspaceStore, evictWorkspaceToken, ownerCredentialStore, connectionStore, resolveWorkspaceUrlKey, workspaceStore, creationLimiter: workspaceCreationLimiter, revokeWorkspaceArtifacts: (args) => workspaceRemovalRevoker.revoke(args) }))
app.use(createOpenRouterAuthRoutes({ userPreferencesStore }))
// Note: Dispatch routes mounted after workspaceFromUrl middleware is defined

// =============================================================================
// Main Application Route
// =============================================================================

/**
 * Helper function to fetch and prepare project data for rendering.
 * Handles both test mode and real API calls.
 *
 * Resolves the provider and credential token from the workspace (LIN-356), so a
 * non-Linear workspace's dashboard reads route through its own provider rather
 * than being hardcoded to Linear. The test-mode mock short-circuit is preserved:
 * `getWorkspaceToken` returns the legacy `accessToken` ('test-token') for the
 * E2E mock workspaces, and resolves to `false` for any non-Linear workspace.
 *
 * @param {import('./lib/workspace.js').Workspace} workspace - The workspace whose provider/token serve the reads
 * @param {string|null} teamId - Optional team ID to filter issues by
 * @param {Object} [opts] - LIN-4648 adds two: `readOnly` answers the raw read alone (`fetchRawProjects`), and `heldRead`
 *   prepares a read already made, reading no provider (`prepareProjects`)
 * @returns {Promise<{trees, inProgressTrees, organizationName, teams, selectedTeamId, truncated, cappedTiers, failedTiers, raw, appliedAssigneeName}>} Prepared data for rendering. `failedTiers` and `raw` (LIN-4648): the provider tiers that failed, apart from caps, and the read this was prepared from. `cappedTiers` (LIN-4658): the tiers cut at their limit. `appliedAssigneeName` is the assignee filter that was actually APPLIED to `trees` — null whenever no filter was requested, or a requested one matched nothing and degraded to unfiltered (LIN-2550).
 */
async function fetchAndPrepareProjects(workspace, teamId = null, mockOverride = null, urlKey = null, { slim = false, assigneeName = null, accountId = null, degradeSecondary = false, heldRead = null, readOnly = false } = {}) {
  // LIN-4648: two steps, the provider read (`readProviders`, below) and the preparation over it, so a held read (the page
  // copy, lib/task-facts-holder.js) can be prepared again for each page without a provider call. `readOnly` answers the
  // raw read alone (`fetchRawProjects`); `heldRead` prepares a read already made (`prepareProjects`) and reads nothing.
  // With neither, every caller sees exactly what it saw before.
  const raw = heldRead || await readProviders();
  if (readOnly) return raw;
  const { teams, organizationName, projects: mergedProjects, issues: mergedIssues, selectedTeamId: resolvedTeamId, showSource, truncated, failedTiers, degradedSources, stateMock } = raw;
  // LIN-4658: the lists the read cut at their limit (a held read made before LIN-4658 has none, so `[]`).
  const cappedTiers = Array.isArray(raw.cappedTiers) ? raw.cappedTiers : [];

  // Defensive copy before the synthetic-group injections below (No Project,
  // Periodicals) push onto `projects`. In production `fetchProjects` returns a
  // fresh array each call, but in test mode `projects` is the shared
  // `testMockData.projects` const — mutating it in place leaks a duplicate
  // Periodicals/No-Project entry into every later request (LIN-345).
  let projects = [...mergedProjects];
  // LIN-769: hide cancelled issues from the dashboard entirely, mirroring how
  // trashed issues never enter the rendered list (they are excluded from Linear
  // collections; cancelled ones are not, so we drop them here). Filtering at this
  // single pre-forest seam hides them from the project tree, the in-progress
  // ancestor context, and the recent-activity feed at once — without touching the
  // shared terminal/glyph helpers, so completed (✓) and duplicate stay visible.
  let issues = mergedIssues.filter(issue => !isHiddenState(issue));
  // LIN-4068: the set every task's state is gathered over: after the hidden drop, BEFORE the assignee filter, so a
  // filtered view still sees every descendant. The assignee filter below reassigns `issues`; this array is not changed.
  // This function writes nothing: its callers hand the result to the holder's write gate (`lib/task-facts-holder.js`).
  const stateIssues = issues;

  // LIN-2525: the assignee filter's available options are the full,
  // team-scoped set — computed BEFORE the assignee filter below narrows
  // `issues`, so the dropdown never shrinks to just the current selection.
  const availableAssignees = [...new Set(
    issues.map(issue => issue.assignee?.name).filter(Boolean)
  )].sort();

  // LIN-2525: apply the assignee filter once, before any of the three forest
  // builders consume `issues` — filtering after would tear matched issues out
  // of their tree context (an ancestor's project grouping, an in-progress
  // parent's subtask list). expandToTreeContext (LIN-2524) keeps the matched
  // issues' ancestor chain AND descendants, source-qualified (LIN-544) via
  // nodeKey — never a raw issue.id walk.
  // LIN-2550: `null` until the filter actually narrows the set. This is the
  // assignee half of the invariant LIN-2520's R4 tightened for the team filter
  // — the caller must label the navbar off what the render APPLIED, never off
  // what the URL asked for — and it mirrors `selectedTeamId: resolvedTeamId`
  // below, which reports the resolved team rather than the requested one.
  let appliedAssigneeName = null;
  if (assigneeName) {
    const matchedIds = new Set(
      issues.filter(issue => issue.assignee?.name === assigneeName).map(nodeKey)
    );
    // LIN-2526: a resolved name matching nothing in the loaded set (most
    // notably `me` for a viewer with no assigned issues) degrades SILENTLY to
    // unfiltered rather than rendering an empty dashboard — no visible error.
    // The degrade stays; LIN-2550 only stops the nav label asserting a filter
    // this branch declined to apply.
    if (matchedIds.size > 0) {
      const relevantIds = expandToTreeContext(issues, matchedIds);
      issues = issues.filter(issue => relevantIds.has(nodeKey(issue)));
      appliedAssigneeName = assigneeName;
    }
  }

  // Build issue tree structure (parent-child relationships)
  const forest = buildForest(issues);

  // Resolve the workspace-scoped `periodicals` flag (mechanism: LIN-340;
  // consumer: LIN-341). The read site was wired in by LIN-340 — this is where
  // LIN-341 actually consumes it to gate the synthetic group below. Off (and a
  // no-op) whenever urlKey is absent, which keeps the prototype swipe/swim/ship
  // views — and the unauthenticated/landing paths — on unchanged behaviour.
  let periodicalsEnabled = false;
  if (urlKey) {
    periodicalsEnabled = await isWorkspaceFeatureEnabled({
      urlKey,
      featureKey: WORKSPACE_FEATURES.PERIODICALS,
      store: workspacePreferencesStore
    });
  }

  // Add virtual "No Project" if there are issues without a project
  if (forest.has(NO_PROJECT_ID)) {
    projects.push({
      id: NO_PROJECT_ID,
      name: 'No Project',
      content: null,
      url: null,
      sortOrder: Number.MAX_SAFE_INTEGER // Always sort last
    });
  }

  // LIN-341: inject the synthetic Periodicals group behind the workspace flag.
  // Mirrors the "No Project" virtual-project pattern: a synthetic project entry
  // (so the trees mapping renders it) plus a forest entry holding the periodical
  // template rows. Templates are app-only and never written to Linear.
  if (periodicalsEnabled) {
    projects.push({
      id: PERIODICALS_PROJECT_ID,
      name: 'Periodicals',
      content: null,
      url: null,
      sortOrder: Number.MAX_SAFE_INTEGER // Sort last, alongside "No Project"
    });
    forest.set(PERIODICALS_PROJECT_ID, { roots: buildPeriodicalNodes() });
  }

  // Build in-progress tree with ancestor chains for context
  const inProgressTrees = buildInProgressForest(issues, projects);

  // Build the recent activity forest: one day of tracker activity (LIN-4113: the window is RECENT_WINDOW_DAYS, lib/tree.js)
  const recentActivityTrees = buildRecentActivityForest(issues, projects, RECENT_WINDOW_DAYS);

  // Build tree structure for each project, separating complete from incomplete
  const trees = projects
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map(project => {
      const { roots } = forest.get(project.id) || { roots: [] };
      const { incomplete, completed, completedCount } = partitionCompleted(roots);
      const collapsed = incomplete.length === 0 && completedCount === 0;
      return { project: { ...project, collapsed }, incomplete, completed, completedCount };
    });

  // LIN-4648: `raw` is the read this was prepared from, so a caller that holds the read holds exactly what was prepared.
  return { trees, inProgressTrees, recentActivityTrees, organizationName, teams, selectedTeamId: resolvedTeamId, periodicalsEnabled, showSource, truncated, cappedTiers, failedTiers, raw, availableAssignees, appliedAssigneeName, degradedSources, stateIssues, stateMock };

  /**
   * LIN-4648: the provider fan-out alone, with no preparation: what a page copy holds. The result is read-only to every
   * consumer (`prepareProjects` copies before it changes anything), because one held read is prepared for many pages.
   *
   * `failedTiers` is the list of provider tiers whose pass threw, merged across bindings, or null when a truncated binding
   * did not say why it was truncated (every provider but Jira). `cappedTiers` (LIN-4658) is the list of tiers cut at their
   * limit, merged the same way. With more than one binding each name carries its provider (`jira:to-do`), so the page's
   * notice (lib/components/read-notice.js) can say which source it is about; with one it is the provider's bare name.
   * Every provider read passes `allowCut: true` (LIN-4658): this read serves pages, and every page that prepares it draws
   * the notice, so Jira's in-progress cap cuts and is named here instead of failing the page. The task-facts holder's
   * write gate still refuses any cut read (lib/task-facts-holder.js `gateRefusalOf`). `pageCopy` is whether every binding's provider declares
   * that its read may be held (`provider.pageCopy`); a copy is held for nothing else.
   *
   * @returns {Promise<{teams: Array, organizationName: string, projects: Array, issues: Array, selectedTeamId: string|null,
   *   showSource: boolean, truncated: boolean, cappedTiers: string[], failedTiers: string[]|null, degradedSources: Array,
   *   stateMock: boolean, pageCopy: boolean}>}
   */
  async function readProviders() {
    // Fan out across ALL of the workspace's provider bindings and merge the
    // results, rather than resolving a single provider (LIN-544). A legacy/Linear
    // workspace has exactly one synthesized binding here, so the merge is a no-op
    // and the output stays byte-identical (pinned by render.test.js parity test).
    // The merge keys collision-safely on `<source>:<id>` inside buildForest, and
    // the source badge is rendered downstream when >1 source is present.
    const bindings = getBindingsForWorkspace(workspace);

    // Org-level metadata (org name, team selector) comes from the primary
    // (active) binding only — the merged dashboard still presents ONE workspace
    // identity; only the issue/project lists fan out across sources.
    let teams = [];
    let organizationName = 'Projects';
    const mergedProjects = [];
    const mergedIssues = [];
    // Whether ANY binding's read hit its provider-side cap (LIN-2006) — read off
    // each binding's own result object, never off mergedIssues/issues after the
    // push/filter below, which would silently drop an array-property flag the
    // same way `.map()` does inside the provider.
    let truncated = false;
    // LIN-4648: which tiers failed, as each binding reports it; null once a truncated binding gives no reason.
    let failedTiers = [];
    // LIN-4658: which tiers were cut at their limit, as each binding reports it.
    const cappedTiers = [];
    // LIN-4658: with more than one binding a tier name carries its provider, so the notice can say which source was cut.
    const tierName = (provider, tier) => (bindings.length > 1 ? `${provider}:${tier}` : tier);
    // LIN-4648: whether every binding's provider declares that its read may be held as a page copy. The same rule as
    // `servesPageCopy` (which pages check before reading); computed here per binding, inside this function, because the
    // unit tests that slice this function from server.js run it without the rest of the file.
    let pageCopy = bindings.length > 0;
    // LIN-2025: the raw, unvalidated teamId is resolved against the PRIMARY
    // binding's already-fetched team list (below) — graceful drop-to-unscoped
    // on no match, byte-identical passthrough on a teamless provider's empty
    // list (F1). Resolving only once, on the primary iteration, costs no extra
    // round trip: every binding already fetches its own team list this loop.
    let resolvedTeamId = teamId;
    // LIN-4068: whether this fetch read a mock set (`mockOverride` or test-mode data), for the holder's write gate.
    let stateMock = !!mockOverride;
    // LIN-3774: sources left out because a secondary binding still failed after a
    // re-mint, reported as `{ provider, scope }` for the dashboard notice.
    const degradedSources = [];
    // Org metadata and the team ref come from the first binding that loads — the
    // first binding whenever nothing degrades, so a healthy workspace is unchanged.
    let metadataTaken = false;

    for (let i = 0; i < bindings.length; i++) {
      const binding = bindings[i];
      const isPrimary = !metadataTaken;
      // LIN-3774: re-mint a secondary connection-backed token that is near expiry
      // BEFORE the provider call below reads it (no-op for every other binding).
      await secondaryRemint.ensureFresh(workspace, binding, accountId);
      try {
        const provider = getProvider(binding.provider);
        // LIN-3124 PR3 (D15): read through the binding accessor so a
        // connection-backed binding's credential (the per-request side-table) is
        // served too. Legacy returns the same `binding.credentials` object, so this
        // is byte-identical for every legacy binding.
        const bindingToken = getBindingCredentials(binding)?.token;
        // The per-call read scope: the bare token for Linear/local (byte-identical),
        // or a { token, repo } credential for a GitHub App binding so the provider
        // builds a request-time client from the installation token (LIN-713) — the
        // boot client is never configured in production. Renamed from `bindingScope`
        // (LIN-3240): the string `bindingScope` is now the row STAMP (`binding.scope`),
        // a selection key only — never a credential.
        const bindingCallScope = getBindingCallScope(binding);
        // Use mock data in test mode to avoid hitting the provider API
        const isTestMode = isHermeticTestToken(bindingToken);
        // LIN-4068: a mock set is never held (the write gate refuses it), so the result says whether one was used.
        if (isTestMode) stateMock = true;

        // Fetch teams (primary binding only)
        const bindingTeams = isTestMode
          ? testMockTeams
          : await provider.fetchTeams(bindingCallScope);

        let bindingTeamId = resolvedTeamId;
        if (isPrimary) {
          bindingTeamId = matchTeamId(bindingTeams, teamId);
        }

        // Fetch projects and issues (filtered by team if specified).
        // `slim` (LIN-442) is the homepage's description-trim: it only reaches the
        // dashboard + its token-refresh retry, never swim/ship/swipe, which keep the
        // full query.
        // LIN-4658: `allowCut`, because every reader of this read either draws the notice (the pages) or refuses a cut read
        // before using it: createTaskFactsRefresh (lib/task-facts-holder.js) draws nothing, and its gate (gateRefusalOf)
        // refuses a truncated read, so a cut read never reaches the held facts (see the JSDoc above).
        let { organizationName: orgName, projects, issues, truncated: bindingTruncated, failedTiers: bindingFailedTiers, cappedTiers: bindingCappedTiers } = isTestMode
          ? (mockOverride || testMockData)
          : await provider.fetchProjects(bindingCallScope, bindingTeamId, { slim, allowCut: true });

        // In test mode, manually filter issues by team
        if (isTestMode && bindingTeamId) {
          issues = issues.filter(i => i.team?.id === bindingTeamId);
        }

        if (isPrimary) {
          resolvedTeamId = bindingTeamId;
          teams = bindingTeams;
          organizationName = orgName;
          metadataTaken = true;
        }
        mergedProjects.push(...projects);
        mergedIssues.push(...issues);
        truncated = truncated || !!bindingTruncated;
        if (provider.pageCopy !== true) pageCopy = false;
        if (Array.isArray(bindingFailedTiers)) {
          if (failedTiers) failedTiers.push(...bindingFailedTiers.map((tier) => tierName(binding.provider, tier)).filter((name) => !failedTiers.includes(name)));
        } else if (bindingTruncated) {
          failedTiers = null;
        }
        if (Array.isArray(bindingCappedTiers)) {
          cappedTiers.push(...bindingCappedTiers.map((tier) => tierName(binding.provider, tier)).filter((name) => !cappedTiers.includes(name)));
        }
      } catch (error) {
        // LIN-3774: tag the failure with its binding so handleUnauthorizedError can
        // re-mint THAT binding (and not spend the active binding's refresh) and
        // LIN-3775's error pages can name the source. Every binding is tagged,
        // the active one included; only the handler's scope check decides routing.
        if (error && typeof error === 'object') {
          try { error.binding = { provider: binding.provider, scope: binding.scope, connectionId: binding.connectionId }; } catch { /* frozen error: stays untagged */ }
        }
        // Degrade instead of failing the page: only on the retry pass (which exists
        // only because of a 401 and has already attempted a renewal), and only for a
        // secondary (LIN-3790: any non-active binding, legacy and refresh-token kinds
        // included; the active binding still rethrows). The first pass always
        // rethrows, so a non-auth failure fails the page as it does today.
        if (degradeSecondary && secondaryRemint.isSecondaryBinding(workspace, binding)) {
          console.error(`Secondary ${binding.provider} source (${binding.scope}) failed after renewal attempt; rendering without it:`, error);
          degradedSources.push({ provider: binding.provider, scope: binding.scope });
          continue;
        }
        throw error;
      }
    }

    // Multi-source workspace → render a per-task source badge (suppressed for a
    // single-provider workspace so the Linear-only render stays byte-identical).
    const showSource = bindings.length > 1;

    return {
      teams, organizationName, projects: mergedProjects, issues: mergedIssues, selectedTeamId: resolvedTeamId, showSource,
      truncated, cappedTiers, failedTiers, degradedSources, stateMock, pageCopy,
    };
  }
}

/**
 * LIN-4648: whether this workspace's pages may be served from a held copy: every binding's provider declares it
 * (`provider.pageCopy`, Jira today). Any other workspace's pages read live, as they always have.
 * @param {import('./lib/workspace.js').Workspace} workspace
 */
function servesPageCopy(workspace) {
  const bindings = workspace ? getBindingsForWorkspace(workspace) : [];
  if (bindings.length === 0) return false;
  return bindings.every((binding) => {
    try {
      return getProvider(binding.provider)?.pageCopy === true;
    } catch {
      return false;
    }
  });
}

/**
 * LIN-4648: the fetch a page in scope calls (Home, Backlog, `/api/home-rows` through lib/home-pipeline.js, and Search).
 * Same arguments and result as `fetchAndPrepareProjects`. For a workspace that serves page copies, the raw read comes
 * from the page reader (`readPageCopy`, lib/task-facts-holder.js `createPageCopyReader`) by the request's own entry key,
 * and is prepared here for this page's assignee filter. Anything else (a mock set, a degraded retry, another provider)
 * is the live read, unchanged. A result served from a copy is marked `fromCopy`, so the task-facts gate does not write
 * an older read as if it were new.
 */
async function fetchPageProjects(workspace, teamId = null, mockOverride = null, urlKey = null, opts = {}) {
  if (mockOverride || opts.degradeSecondary || !servesPageCopy(workspace)) {
    return fetchAndPrepareProjects(workspace, teamId, mockOverride, urlKey, opts);
  }
  const { raw, source } = await readPageCopy({ workspace, teamId, accountId: opts.accountId ?? null, slim: !!opts.slim });
  const prepared = await prepareProjects(raw, { urlKey, assigneeName: opts.assigneeName ?? null });
  if (source !== 'live') prepared.fromCopy = true;
  return prepared;
}

/**
 * LIN-4648: the provider fan-out alone, with no preparation: what a page copy holds (`fetchAndPrepareProjects`'s
 * `readProviders`). Read-only to every consumer, because one held read is prepared for many pages.
 */
function fetchRawProjects(workspace, teamId = null, mockOverride = null, { slim = false, accountId = null, degradeSecondary = false } = {}) {
  return fetchAndPrepareProjects(workspace, teamId, mockOverride, null, { slim, accountId, degradeSecondary, readOnly: true });
}

/**
 * LIN-4648: the preparation over one raw read (`fetchRawProjects`): the hidden-state drop, the assignee cut, the forests,
 * the trees and the Periodicals flag. It never changes `raw` and reads no provider.
 */
function prepareProjects(raw, { urlKey = null, assigneeName = null } = {}) {
  return fetchAndPrepareProjects(null, null, null, urlKey, { assigneeName, heldRead: raw });
}

/**
 * Handles workspace removal after authentication failure.
 * Removes the workspace from session, then either redirects to switch
 * workspace or shows the landing page if no workspaces remain.
 */
async function handleWorkspaceRemoval(session, workspaceId, res, deleteDurable = true) {
  // LIN-1507: capture the workspace's urlKey BEFORE removeWorkspace() drops it
  // from session.workspaces — by the time `remaining === 0` below, it's gone.
  const removedWorkspace = session.workspaces?.find(w => w.id === workspaceId);
  // LIN-4700: 'lost': an auth failure dropped it, the person did not remove it, so the edge stays live.
  const remaining = removeWorkspace(session, workspaceId, 'lost');
  const deployInfo = getDeployInfo()

  // LIN-1524 close-out Finding #1: the removed workspace's durable credential
  // must not outlive its session-side removal — belongs here, before the
  // branch, since `removedWorkspace` is gone from session.workspaces either way.
  // LIN-1545 (S2): `deleteDurable` gates that delete so the shared durable
  // credential is revoked ONLY on a definitive removal, never on a transient
  // refresh blip. It defaults true, so every genuine-removal caller keeps its
  // unconditional-delete semantics (and this stays one textual delete site, in
  // the same pre-branch order, for the LIN-1524 census); the reactive
  // 401-retry path passes it explicitly and, on a transient failure, never
  // calls this at all.
  // LIN-1887 N2: WHOLE-WORKSPACE removal deletes EVERY provider partition, not
  // one. A partition-scoped delete here would silently orphan the other
  // provider's durable credential for a workspace that no longer exists — and
  // since the partition arrived in this same change, using the old single-record
  // verb would have been a silent regression rather than a visible one.
  if (removedWorkspace && deleteDurable) {
    await ownerCredentialStore.deleteAll(session.accountId, removedWorkspace.urlKey);
    // LIN-3619: whole workspace left the session, so its tokens and /t/ links
    // go with the credential (LIN-3421's rule; runner lineage stays owner-only).
    await workspaceRemovalRevoker.revoke({ urlKey: removedWorkspace.urlKey, workspaceId: removedWorkspace.id, accountId: session.accountId });
    // LIN-3124 PR2 (D4, whole-workspace removal): last-referent per
    // connection-backed binding. Inert for a legacy workspace.
    await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace: removedWorkspace, mode: 'remove', evict: evictReferentFor(session.accountId) })
  }

  // accountId is still live here — only `workspaces`/`activeWorkspaceId` were
  // touched above, and destroy()'s callback runs after the session data is gone.
  // LIN-1518: hoisted above the branch, same reasoning as the durable delete
  // directly above — `removedWorkspace` has left session.workspaces either way,
  // so the cache must not keep answering for it in the remaining>0 arm either
  // (previously it did, for up to the full TTL: an honesty regression against
  // LIN-1506's taxonomy, not a live-credential leak). Deliberately NOT gated on
  // `deleteDurable`: that flag governs revoking the SHARED durable credential
  // on a transient blip, whereas this session's own cached entry is stale the
  // moment removeWorkspace ran — which is unconditional.
  if (removedWorkspace) {
    evictWorkspaceTokenPair(evictWorkspaceToken, removedWorkspace.urlKey, session.accountId);
  }

  if (remaining > 0) {
    await saveSession(session);
    return res.redirect('/');
  }

  // LIN-4701 (D10): an account with an email identity keeps its session with no workspace (see ensureValidToken).
  if (await keepsSignedInWithoutWorkspaces(session)) {
    await saveSession(session);
    return res.redirect('/account');
  }

  return new Promise((resolve) => {
    session.destroy((err) => {
      if (err) console.error('Session destroy error:', err);
      const html = renderLandingPage({ deployInfo, githubEnabled: getProvider('github').entryCta.isConfigured(), jiraEnabled: getProvider('jira').entryCta.isConfigured(), emailEnabled: isEmailSignInAvailable() });
      res.send(html);
      resolve();
    });
  });
}

/**
 * Attempts to refresh an expired token and retry the request. The caller
 * (handleUnauthorizedError) has already confirmed a durable record exists to
 * refresh from; LIN-1546 routes the actual rotation through the shared
 * single-flight seam (durable read + refresh + CAS write + race re-read) rather
 * than reading + refreshing + rotating inline, so this reactive-401 human
 * refresh COALESCES with a concurrent proactive-human or headless refresh and a
 * race loser converges on the winner's token instead of a spurious EXPIRED. The
 * seam re-reads the durable record itself (a cheap redundant point-read past the
 * caller's gate), which is what lets it coalesce on the shared key.
 */
async function handleTokenRefreshAndRetry(workspace, session, teamId, assigneeState, openRouterSource, res, { provider, exchange } = {}) {
  const refreshed = await refreshOwnerCredential({
    ownerAccountId: session.accountId,
    urlKey: workspace.urlKey,
    provider,
    refreshAccessToken: exchange,
    store: ownerCredentialStore,
    lifecycleEventStore: credentialLifecycleEventStore
  });
  // The durable record vanished between the caller's gate and here (rare): treat
  // it as a non-definitive failure so the caller's catch 503s rather than
  // deleting — a genuine EXPIRED still throws from inside the seam above.
  if (!refreshed) {
    throw new Error(`No durable ${provider} credential to refresh workspace ${workspace.id}`);
  }
  // Session-side mirror only (accessToken/tokenExpiresAt), outside the seam —
  // the durable rotation already landed inside it.
  applyAccessTokenToWorkspace(workspace, refreshed.token, refreshed.expiresAt);
  await saveSession(session);
  console.log('Token refreshed after 401, retrying request');
  return renderDashboardAfterRefresh(workspace, session, teamId, assigneeState, openRouterSource, res);
}

/**
 * Renders the dashboard after a successful post-401 credential refresh/re-mint (LIN-1503, LIN-2526). The render tail
 * is lib/dashboard-refresh.js; this passes it the server's own reads, so every caller keeps the same signature.
 */
async function renderDashboardAfterRefresh(workspace, session, teamId, assigneeState, openRouterSource, res) {
  // LIN-4644: the refresh offers Me by the same rule as the page it replaces (canFilterByMeFor), read as this session.
  const canFilterByMe = await canFilterByMeFor({ session, workspace }, getProviderForWorkspace(workspace));
  return renderRefreshedDashboard({
    customPromptsStore, getDeployInfo, getFeatureFlags, fetchAndPrepareProjects,
    resolveRunControls, homeRowStates, orderIssuesForSwipe, renderPage, writeTaskFacts,
    taskModeStore, accountStore, readFilledRung, workspaceHaltStore
  }, { workspace, session, teamId, assigneeState, canFilterByMe, openRouterSource, res });
}

/**
 * Handles 401 Unauthorized errors from the Linear API.
 */
async function handleUnauthorizedError(workspace, session, teamId, assigneeState, openRouterSource, res, error = null) {
  // PAT tokens cannot be refreshed — show a clear error
  if (workspace.isPAT) {
    const html = renderErrorPage('Access Token Invalid',
      'Your LINEAR_ACCESS_TOKEN is no longer valid. Please check the token and restart the server.', {
        action: 'Try again',
        actionUrl: '/'
      });
    // LIN-1507: this destroys the WHOLE session, not just the dead-PAT
    // workspace — and a PAT session is NOT guaranteed single-workspace: OAuth
    // login preserves and appends to session.workspaces rather than replacing
    // it (routes/auth.js's mode:'new' callback restores existingWorkspaces
    // before upsertWorkspace), so a PAT session can accumulate a co-resident
    // OAuth workspace (docs/architecture/auth.md: "OAuth still works alongside
    // PAT"). Evicting
    // only `workspace` would leave that co-resident workspace's cached token
    // outliving the session for up to the full TTL — the exact defect this
    // ticket exists to close. Evict every workspace on the session, the same
    // treatment as /logout, capturing before destroy() wipes the data.
    evictAllWorkspaceTokens(evictWorkspaceToken, session.workspaces, session.accountId);
    session.destroy(() => res.status(401).send(html));
    return;
  }

  // LIN-3774: a tagged failure from a SECONDARY binding renews THAT binding only
  // (when it is renewable) — it is not evidence the active binding's credential
  // is bad, so the ladder below (a Linear refresh-token rotation, the owner
  // credential store, workspace removal) is skipped. LIN-3790 widened this from
  // connection-backed GitHub-family to every non-active binding: refresh-token
  // kinds renew through the same seam, and a legacy / unhydrated secondary has no
  // renewal (`remint` is a no-op) and just degrades, where its 401 used to go down
  // the active ladder and could end in `handleWorkspaceRemoval`. Guarded on
  // `error?.binding` so a caller that passes no error never touches the seam. The
  // retry always renders the dashboard (LIN-2526, all five routes) with
  // `degradeSecondary`, so a source that is still dead shows the notice instead
  // of a 503. Untagged and active-tagged errors fall through.
  const failedSecondary = error?.binding ? secondaryRemint.bindingForError(workspace, error) : null;
  if (failedSecondary) {
    await secondaryRemint.remint(workspace, failedSecondary, session.accountId);
    try {
      return await renderDashboardAfterRefresh(workspace, session, teamId, assigneeState, openRouterSource, res);
    } catch (renderError) {
      // LIN-3790 R1: an auth error from the ACTIVE binding (or untagged) on this
      // retry is the active binding's own recovery problem, which the dead
      // secondary was hiding behind the 503. Fall out of the arm into the active
      // ladder below (no recursion, so the arm cannot re-enter). A secondary-tagged
      // or non-auth failure keeps the 503.
      const activeAuthFailure = isAuthError(renderError)
        && !(renderError?.binding && secondaryRemint.bindingForError(workspace, renderError));
      if (!activeAuthFailure) {
        const ref = errorReference();
        console.error('Post-secondary-remint dashboard render failed (workspace preserved):', renderError, `[ref ${ref}]`);
        return res.status(503).send(renderSourceErrorPage(renderError, workspace, { ref, relink: relinkNotice }));
      }
    }
  }

  // LIN-1885: a Jira API-token credential is a static, user-supplied secret
  // with NO renewal mechanism — unlike GitHub-family's re-mintable
  // installation token or Linear's refresh_token exchange, there is genuinely
  // nothing to retry. Without this branch, a Jira workspace falls through to
  // neither the isPAT nor the github-family arm, has no durable Linear-style
  // credential record (so `durableRecord?.refreshToken` below is always
  // falsy), and lands on the destructive fallthrough at the bottom of this
  // function — the exact defect class LIN-1503 closed for GitHub-family
  // workspaces, still open here until now.
  //
  // The right in-tree analogue is the isPAT branch just above: render an
  // actionable "invalid, go re-link" page and stop — no
  // handleTokenRefreshAndRetry (nothing to refresh), no
  // handleWorkspaceRemoval / durable-credential delete (nothing revoked on
  // Harbour's side; the workspace and its OTHER bindings are still real), and
  // — UNLIKE isPAT — no evictAllWorkspaceTokens / session teardown. isPAT
  // tears down the whole session because a PAT session is (near-)always
  // single-workspace, so destroying it is PAT's closest approximation of
  // "just this workspace" (LIN-1507's reasoning). A Jira binding is instead
  // one binding on an otherwise-multi-provider workspace: destroying the
  // whole session over one dead Jira token would strand every co-resident
  // workspace's still-healthy cached token for no reason — a new,
  // disproportionate defect, not a fix. The action link points straight at
  // the re-link form (not a dead-end settings page) since the only recovery
  // from a dead Jira token is a human re-link.
  //
  // Placed BEFORE the github-family guard (LIN-1885 research finding 2): the
  // two guards are mutually exclusive on `workspace.provider`, so this has no
  // effect on the github-family branch's own pinned test slices below, but
  // keeps this branch from ever being silently swallowed by a future
  // widening of that guard's boundary.
  // LIN-1887 Step 1: from here down this is the SAME provider-declared strategy
  // `ensureValidToken` reads. Before, this ladder answered "how do I refresh
  // this?" independently, which is why the proactive path's fail-safe was only
  // half a fail-safe — a workspace it spared was destroyed one hop later at this
  // function's fallthrough, on its first 401.
  const declaration = refreshDeclarationFor(workspace);
  const provider = normalizeProvider(workspace);
  // LIN-3124 PR3 (D2/D7): the connection-backed arm. When set, the refresh
  // routes through the Connection and PRECEDES the legacy-key durable read, so a
  // connection-backed 401 never reads a null legacy record and falls through to
  // workspace removal.
  const connectionId = activeConnectionIdForWorkspace(workspace);

  // LIN-1503: GitHub-family credentials are RE-MINTED from installationId + the
  // App JWT, never refreshed from a stored refresh token — so they must never
  // fall through to the Linear durableRecord check below (which would always
  // read false for them and remove a recoverable workspace). Mirrors
  // ensureValidToken's own provider branch (`server.js:647-648`), reusing the
  // same remintActiveCredential seam. Two INDEPENDENTLY-scoped try/catches, not
  // one: a successful re-mint followed by a failed render (e.g. a GitHub 403
  // rate-limit — isAuthError matches 403 as well as 401) must NOT be treated as
  // a remint failure and destroy the workspace.
  if (declaration.strategy === REFRESH_STRATEGY.REMINT) {
    try {
      // Bounded to ONLY the re-mint + session-save, matching ensureValidToken's
      // own try scope exactly (server.js:631-689) — it never wraps a render.
      // Consequence, accepted deliberately (LIN-1503 close-out, ledger row 5): a
      // saveSession failure AFTER a successful re-mint lands in the catch below
      // and removes the workspace, even though the credential itself is healthy.
      // That is the same outcome ensureValidToken's identically-scoped try
      // produces for the same failure, so the two paths stay consistent; the
      // session is unusable either way. Covered by
      // tests/unit/lin-1503-github-family-401-remint-behaviour.test.js.
      // LIN-3124 PR3 (D7): a connection-backed remint kind re-mints through
      // the Connection; remintActiveCredential refuses connection-backed
      // bindings by design.
      if (connectionId) {
        const refreshed = await connectionAccess.refreshConnectionForWorkspace({ _id: connectionId, provider }, session.accountId, workspace.urlKey);
        if (!refreshed) throw new Error(`No connection credential to re-mint for workspace ${workspace.id}`);
        // Review blocker 2: the retry render below uses the re-minted token.
        rehydrateAfterRefresh(workspace, refreshed);
      } else {
        await remintActiveCredential(workspace, getProviderForWorkspace(workspace));
      }
      await saveSession(session);
    } catch (remintError) {
      // GitHub-family errors are plain Error, never TokenRefreshError, so
      // isDefinitiveRevocation/isTransientRefreshFailure (both
      // `instanceof TokenRefreshError` checks) would always read false here —
      // reusing Linear's split would misclassify every failure as transient
      // and never remove a genuinely revoked installation. Unconditional
      // removal is the correct, already-established precedent
      // (ensureValidToken's own catch takes the same action on remint failure).
      // deleteDurable is `false`, which RESTORES parity with ensureValidToken's
      // catch rather than departing from it (LIN-1503 close-out, O1): that catch
      // gates its own durable delete on isDefinitiveRevocation(), which is
      // `instanceof TokenRefreshError && code === 'EXPIRED'` and therefore ALWAYS
      // false for a plain-Error GitHub re-mint failure — so it never deletes the
      // durable record on this failure either. lib/token-refresh.js:30-33 states
      // that contract ("both human refresh paths gate their durable delete on
      // this predicate so they can never diverge"); `false` is what upholds it.
      // The independent reason it is correct regardless of parity — restated at
      // LIN-1887 close-out (F1), because the premise it used to rest on is one
      // this ticket REPEALED. It used to read "the durable record is keyed per
      // workspace identity (accountId, urlKey), not per binding, so a co-resident
      // Linear credential must not be deleted over a GitHub-family re-mint
      // failure". Records are now keyed per binding-provider
      // (accountId, urlKey, provider — LIN-1887 N2/G1), so that sentence is
      // false. `false` is still right, and for a STRONGER reason than the old
      // one gave: `deleteDurable: true` routes to `deleteAll`, the
      // whole-workspace verb, which would revoke EVERY partition — including the
      // co-resident Linear one — over one binding's re-mint failure. The
      // partitioning made a narrower delete expressible; it did not make this
      // one appropriate, because a GitHub-family re-mint failure is not evidence
      // that any stored refresh token is dead (github-family owns no durable
      // record at all). Nothing to revoke, so revoke nothing.
      console.error('GitHub credential re-mint failed after 401:', remintError);
      return handleWorkspaceRemoval(session, workspace.id, res, false);
    }
    try {
      // Explicitly awaited so a render rejection reaches THIS catch, not the
      // one above — the re-mint already succeeded, so a render failure (e.g.
      // the same rate limit hitting again) must preserve the workspace and
      // fail only this request, retryably.
      return await renderDashboardAfterRefresh(workspace, session, teamId, assigneeState, openRouterSource, res);
    } catch (renderError) {
      const ref = errorReference();
      console.error('Post-remint dashboard render failed (workspace preserved):', renderError, `[ref ${ref}]`);
      return res.status(503).send(renderSourceErrorPage(renderError, workspace, { ref, relink: relinkNotice }));
    }
  }

  // LIN-1524 (folding in LIN-1503's mandatory predicate half): re-point at the
  // durable record instead of the session-side `workspace.refreshToken`,
  // which Linear no longer carries — that gate would now be permanently
  // false for Linear too, and every 401 would delete the workspace instead of
  // refreshing it (the same LIN-1499 destructive-mode defect class, this time
  // for Linear). GitHub-family is now branched above, so this remains the
  // Linear-only path — byte-identical to before this ticket otherwise.
  // LIN-1887 Step 1: `none` — and an `oauth-refresh` provider with no wired
  // exchange — render the non-destructive re-link response and STOP. No
  // handleTokenRefreshAndRetry, no handleWorkspaceRemoval, no
  // evictAllWorkspaceTokens, and no session teardown. This is the branch that makes
  // the fail-safe real: before it, `local` and every unregistered provider
  // reached the removal fallthrough at the bottom of this function on their
  // first 401.
  const exchange = refreshExchangeFor(provider);
  if (declaration.strategy === REFRESH_STRATEGY.NONE || !exchange) {
    if (declaration.strategy !== REFRESH_STRATEGY.NONE) {
      console.error(`No refresh exchange wired for provider ${provider} — treating as non-refreshable`);
    }
    return sendRelinkNotice(workspace, res);
  }

  // LIN-3124 PR3 (D7/D4): a connection-backed workspace refreshes through
  // the Connection. This arm PRECEDES the legacy-key durable read below, so a
  // connection-backed Linear 401 never reads a null legacy record and falls
  // through to workspace removal. A definitive revocation deletes the
  // Connection at this site (D4) before the destructive/non-destructive split.
  if (connectionId) {
    let refreshed;
    try {
      refreshed = await connectionAccess.refreshConnectionForWorkspace({ _id: connectionId, provider }, session.accountId, workspace.urlKey);
      if (!refreshed) throw new Error(`No connection credential to refresh workspace ${workspace.id}`);
      // Review blocker 2: the retry render below uses the refreshed token.
      rehydrateAfterRefresh(workspace, refreshed);
    } catch (refreshError) {
      const ref = errorReference();
      console.error('Connection refresh failed after 401:', refreshError, `[ref ${ref}]`);
      // LIN-4672: neither a revocation nor a transient failure: the refresh found nothing to refresh. If the stores say
      // the credential is missing or does not open, say THAT (401, workspace kept) rather than answer the generic 503
      // page below, which names no cause and links back into the workspace. A readable store or an unreadable read
      // falls through unchanged.
      if (!isDefinitiveRevocation(refreshError) && !isTransientRefreshFailure(refreshError)
        && await credentialReadability(workspace, session.accountId) === 'unreadable') {
        return sendUnreadableCredentialNotice(workspace, res);
      }
      if (isDefinitiveRevocation(refreshError)) {
        await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace, provider, scope: workspace.activeBinding.scope, mode: 'revoke', evict: evictReferentFor(session.accountId) });
      }
      if (!declaration.destructiveOnFailure) return sendRelinkNotice(workspace, res);
      if (isDefinitiveRevocation(refreshError)) {
        return handleWorkspaceRemoval(session, workspace.id, res, true);
      }
      return res.status(503).send(renderSourceErrorPage(refreshError, workspace, { ref, relink: relinkNotice }));
    }
    try {
      return await renderDashboardAfterRefresh(workspace, session, teamId, assigneeState, openRouterSource, res);
    } catch (renderError) {
      const ref = errorReference();
      console.error('Post-connection-refresh dashboard render failed (workspace preserved):', renderError, `[ref ${ref}]`);
      return res.status(503).send(renderSourceErrorPage(renderError, workspace, { ref, relink: relinkNotice }));
    }
  }

  // LIN-1887 Step 2: provider-scoped read. A Jira 401 must never read, and never
  // spend, the Linear partition.
  const durableRecord = await ownerCredentialStore.get(session.accountId, workspace.urlKey, provider);
  if (durableRecord?.refreshToken) {
    try {
      // LIN-1887 Step 7: an OAuth Jira binding DOES have something to refresh,
      // which is what Phase 1's branch could not say. Basic Jira still reaches
      // the non-destructive response below (it has no durable record), unchanged.
      return await handleTokenRefreshAndRetry(workspace, session, teamId, assigneeState, openRouterSource, res, { provider, exchange });
    } catch (refreshError) {
      const ref = errorReference();
      console.error('Token refresh failed after 401:', refreshError, `[ref ${ref}]`);
      // LIN-4672: as in the connection arm above: the record vanished or does not open -> the credential notice.
      if (!isDefinitiveRevocation(refreshError) && !isTransientRefreshFailure(refreshError)
        && await credentialReadability(workspace, session.accountId) === 'unreadable') {
        return sendUnreadableCredentialNotice(workspace, res);
      }
      // Step 7's invariant, enforced by the declaration rather than by a
      // provider name: a failed refresh may only tear the workspace down for a
      // provider that declares it. A failed Jira refresh degrades to the same
      // re-link page its Basic arm renders.
      // LIN-1887 close-out F2, the reactive twin of `ensureValidToken`'s arm:
      // sparing the workspace does not mean keeping a revoked credential. The
      // durable delete lives below this early return, so without this a Jira
      // `invalid_grant` on a 401 left the dead partition in the store forever.
      // Same partition-scoped delete, same LIN-1545 definitive-revocation gate.
      if (!declaration.destructiveOnFailure) {
        if (isDefinitiveRevocation(refreshError)) {
          await ownerCredentialStore.delete(session.accountId, workspace.urlKey, provider);
          // LIN-3124 PR3 review blocker 3: no Connection release here — the
          // connection arm above returned for a connection-backed active
          // binding, so this legacy arm's revocation must not reach one.
        }
        return sendRelinkNotice(workspace, res);
      }
      // LIN-1545 (S2): mirror the proactive path (S1). Only a DEFINITIVE
      // revocation (invalid_grant → EXPIRED) may delete the shared durable
      // credential and tear the workspace down. A transient refresh blip
      // (NETWORK/INVALID/UNKNOWN) — or a post-refresh rotate/render failure,
      // where the token was in fact just rotated successfully — must keep the
      // durable credential and the workspace, and fail only THIS request
      // retryably, so one blip can't flip every headless worker to
      // WORKSPACE_NOT_CONNECTED.
      if (isDefinitiveRevocation(refreshError)) {
        return handleWorkspaceRemoval(session, workspace.id, res, true);
      }
      return res.status(503).send(renderSourceErrorPage(refreshError, workspace, { ref, relink: relinkNotice }));
    }
  }

  // LIN-1887: no durable record. A non-destructive provider stops at the re-link
  // page. This is the line a Basic-auth Jira workspace lands on (it has no durable
  // owner record at all), so LIN-1885's non-destructive guarantee is preserved by the
  // declaration rather than by a hard-coded `provider === 'jira'` branch above.
  // Until LIN-4672 a destructive provider (Linear) removed the workspace here
  // (LIN-1545/LIN-1524: "genuinely disconnected"); it no longer does, see below.
  //
  // LIN-4672: a miss here (the read above found no record with a refresh token: absent, or it did not open, or a
  // legacy session with no accountId) is asked of `credentialReadability`, the one owner of that verdict. Unreadable
  // -> the credential notice, workspace kept, nothing deleted (Linear and Jira OAuth alike; a Jira Basic binding
  // has no owner record, its token lives in its Connection row (decision-15b9423e, LIN-4663), so `relinkNotice`
  // keeps its API-token Basic copy for it). A readable store or a failed
  // read ('unknown') keeps the pre-LIN-4672 handling below.
  if (await credentialReadability(workspace, session.accountId) === 'unreadable') {
    return sendUnreadableCredentialNotice(workspace, res);
  }
  // A readable store or a failed read ('unknown') is not evidence of a missing credential: do what this arm did
  // before LIN-4672, the same ladder `ensureValidToken` follows for the same state.
  if (!declaration.destructiveOnFailure) {
    return sendRelinkNotice(workspace, res);
  }
  return handleWorkspaceRemoval(session, workspace.id, res);
}

/**
 * Home page - renders landing page or redirects to workspace.
 *
 * For unauthenticated users: Shows pre-rendered static landing page.
 * For authenticated users: Redirects to active workspace URL.
 */
app.get('/', (req, res) => {
  const workspace = req.session.workspaces?.[0]
  const deployInfo = getDeployInfo()

  // Authenticated users redirect to their first workspace
  if (workspace) {
    return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/`)
  }
  // LIN-1892 (N1): a signed-in account with no workspaces (email-only) goes to
  // its account home, not the sign-in landing.
  if (accountHomeRedirect(req, res)) return

  // Show setup notice on localhost when nothing is configured
  const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get('host')?.startsWith(h))
  const hasNoAuth = !patToken() && oauthEnvVars.some(v => !process.env[v])
  const setupNotice = (isLocalhost && hasNoAuth) ? 'setup' : null

  // Unauthenticated users see the landing (LIN-980, trimmed in LIN-4649).
  // LIN-4682: the canonical and social tags take the public-page origin rule (in production with no PUBLIC_ORIGIN, never
  // the Host header); still null when there is no origin at all, so the tags are left out rather than guessed.
  const html = renderLandingPage({ origin: requestOriginOrNull(req) && publicOrigin(req, { safeHost: true }), agentOrigin: publicOrigin(req, { safeHost: true }), deployInfo, setupNotice, githubEnabled: getProvider('github').entryCta.isConfigured(), jiraEnabled: getProvider('jira').entryCta.isConfigured(), emailEnabled: isEmailSignInAvailable() })
  res.send(html)
})

/**
 * Landing swipe page - unauthenticated preview of the swipe view.
 *
 * Renders the swipe view with static landing page data so visitors can
 * explore the UI before signing in.
 *
 * For authenticated users: Redirects to their workspace swipe page; a
 * signed-in account with no workspaces goes to /account (LIN-1892 N1).
 */
app.get('/swipe/:identifier?', (req, res) => {
  const workspace = req.session.workspaces?.[0]

  if (workspace) {
    const dest = req.params.identifier
      ? `/workspace/${encodeURIComponent(workspace.urlKey)}/swipe/${encodeURIComponent(req.params.identifier)}`
      : `/workspace/${encodeURIComponent(workspace.urlKey)}/swipe`
    return res.redirect(dest)
  }
  if (accountHomeRedirect(req, res)) return

  const html = renderSwipePage(
    { projectTrees: landingTrees, inProgressTrees: [], recentActivityTrees: [] },
    { isLanding: true, deployInfo: getDeployInfo(), initialIdentifier: req.params.identifier || null }
  )
  res.send(html)
})

/**
 * Landing swim page - unauthenticated preview of the swim lanes view.
 *
 * Renders the swim view with static landing page data so visitors can
 * explore the UI before signing in.
 *
 * For authenticated users: Redirects to their workspace swim page; a
 * signed-in account with no workspaces goes to /account (LIN-1892 N1).
 */
app.get('/swim', (req, res) => {
  const workspace = req.session.workspaces?.[0]

  if (workspace) {
    return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/swim`)
  }
  if (accountHomeRedirect(req, res)) return

  const html = renderSwimPage(
    { projectTrees: landingTrees, inProgressTrees: [], recentActivityTrees: [] },
    { isLanding: true, deployInfo: getDeployInfo() }
  )
  res.send(html)
})

/**
 * Landing ship page — unauthenticated preview of the radial Ship view.
 * For authenticated users: redirects to their workspace ship page; a
 * signed-in account with no workspaces goes to /account (LIN-1892 N1).
 * Prototype: not linked from navigation.
 */
app.get('/ship', (req, res) => {
  const workspace = req.session.workspaces?.[0]

  if (workspace) {
    return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/ship`)
  }
  if (accountHomeRedirect(req, res)) return

  const html = renderShipPage(
    { projectTrees: landingTrees, inProgressTrees: [], recentActivityTrees: [] },
    { isLanding: true, deployInfo: getDeployInfo() }
  )
  res.send(html)
})

// =============================================================================
// Legal Pages (public, no auth required)
// =============================================================================

app.get('/privacy', (req, res) => {
  res.send(renderPrivacyPolicy({ deployInfo: getDeployInfo() }))
})

app.get('/terms', (req, res) => {
  res.send(renderTermsOfService({ deployInfo: getDeployInfo() }))
})

// =============================================================================
// Archive Pages (public, no auth required)
// =============================================================================
// Numbered standalone HTML documents preserved verbatim under docs/archive/
// (archive #1 is "The Harbour Archive" museum page, January–July 2026). Served
// as-is: each file is a self-contained snapshot, so it bypasses the shared
// shell/nav/footer deliberately. The :n(\d+) param keeps the lookup digits-only.
app.get('/archive/:n(\\d+)', (req, res) => {
  res.sendFile(`${req.params.n}.html`, { root: path.join(PACKAGE_ROOT, 'docs', 'archive') }, (err) => {
    if (err && !res.headersSent) {
      res.status(404).send(renderErrorPage('Not Found', `There is no archive #${req.params.n}.`))
    }
  })
})

// Static design-token reference + visual-regression baseline (LIN-457).
// Deliberately deterministic: no deployInfo, no live data.
app.get('/styleguide', (req, res) => {
  res.send(renderStyleguide())
})

// Public templates catalog (LIN-1889): publishes the 16 non-meta prompt
// templates for anyone to view/copy without auth. Indexable (no noindex) —
// unlike /styleguide and the public /kpis page (mounted below), discovery is the point.
app.get('/templates', (req, res) => {
  res.send(renderTemplatesPage({ deployInfo: getDeployInfo() }))
})

// =============================================================================
// Harbour Library (public, no auth required; LIN-3344, Part A of LIN-3342)
// =============================================================================
// Read-only papers/essays at /library/…, searchable without JS and rendered
// script-safe (see routes/library.js). Mounted at the root because the router
// owns full `/library…` paths; its header middleware is scoped to those paths
// so it cannot touch the rest of the app. `isAuthExemptPath` (which uses
// `isPublicLibraryPath`, and lib/pat-session.js) exempts these paths from auth.
app.use(createLibraryRouter())

// =============================================================================
// KPIs Page (public, no auth required, intentionally unlinked)
// =============================================================================
// Instance-wide aggregate stats. collectKpiStats() is the privacy boundary —
// it returns only counts and app-defined labels, never workspace data — and
// toPublicKpis() cuts that down to what the page draws and applies the
// small-count floor, so the cache below only ever holds the public view.
// The cache, single-flight refresh and handler live in lib/kpi-page.js.
const kpiPage = createKpiPage({
  collect: async () => toPublicKpis(await collectKpiStats({
    sessions: sessionsCollection,
    userPreferences: userPreferencesCollection,
    workspacePreferences: workspacePreferencesCollection,
    customPrompts: customPromptsCollection,
    localIssues: localIssuesCollection,
    dispatchQueue: dispatchQueueCollection,
    dispatchHistory: dispatchHistoryCollection,
    dispatchTokens: dispatchTokensCollection,
    proxyTokens: proxyTokensCollection,
    proxyEvents: proxyEventsCollection,
    agentStatus: agentStatusCollection,
    freeTier: freeTierCollection,
    reportHistory: reportHistoryCollection,
    kpiDailyRollup: kpiDailyRollupCollection
  }, {
    dbBackend: process.env.MONGODB_URI ? 'mongodb' : 'mangodb',
    // LIN-4178: the founder lookup over the raw dispatch collections (batched per urlKey). The public
    // path gets its output only; the query lives in lib/dispatch-store.js (lineageIdentityOfRows).
    lineageIdentity: rows => lineageIdentityOfRows([dispatchHistoryCollection, dispatchQueueCollection], rows),
    // LIN-4201 / LIN-4226: the request records of the same rows' lineages, through the one loader. The cost read makes
    // ONE instance-wide load (no urlKey: each row carries its own).
    requestSource: requestUsageLoader,
    // LIN-2952: the milestone-funnel aggregate's own deps (stores + the dispatch
    // collections), passed in OPTIONS so the aggregate never re-reads through
    // `collections.dispatchHistory`.
    milestoneFunnelDeps: {
      taskModeStore,
      accountStore,
      accountWorkspaceStore,
      closeOutEventsStore,
      dispatchQueue: dispatchQueueCollection,
      dispatchHistory: dispatchHistoryCollection
    }
  })),
  render: view => renderKpisPage(view, { deployInfo: getDeployInfo() }),
  renderError: () => renderErrorPage('Error', 'Could not load instance KPIs. Please try again.')
})

app.get('/kpis', kpiPage.handler)

// =============================================================================
// Workspace-Prefixed Routes
// =============================================================================

/**
 * Middleware to extract and validate workspace from URL.
 * Sets req.workspace for use by route handlers.
 */
function workspaceFromUrl(req, res, next) {
  try {
    const { urlKey } = req.params

    // Validate urlKey format FIRST (before any other checks)
    // This prevents information disclosure about auth state for invalid URLs
    if (!validateWorkspaceUrlKey(urlKey)) {
      // For API routes, return JSON error
      if (req.path.includes('/api/')) {
        return badRequest.json(res, 'Invalid workspace URL')
      }
      // For page routes, show error page (urlKey is sanitized by validation failure)
      return res.status(404).send(renderWorkspaceNotFoundPage('invalid', []))
    }

    // Check if user is authenticated (has any workspaces)
    if (!req.session.workspaces || req.session.workspaces.length === 0) {
      // The one signed-out answer (shared with signedOutGate): JSON 401 for API, redirect to login for pages
      return refuseSignedOut(req, res)
    }

    // Find workspace in session
    const workspace = getWorkspaceByUrlKey(req.session, urlKey)
    if (!workspace) {
      return res.status(404).send(renderWorkspaceNotFoundPage(urlKey, req.session.workspaces || []))
    }

    req.workspace = workspace
    // LIN-4759: opening a workspace makes it the current one, so pages outside a workspace name where you are. Only on a
    // page navigation: an /api/ poll from a tab left on another workspace must not flip it back. The one write for an
    // opened workspace is the codec's (makeWorkspaceCurrent); express-session saves the change with the response.
    if (isPageNavigation(req)) makeWorkspaceCurrent(req.session, workspace)
    next()
  } catch (error) {
    console.error('Error in workspaceFromUrl middleware:', error)
    if (req.path.includes('/api/')) {
      return serverError.json(res, 'Internal server error')
    }
    return res.status(500).send(renderErrorPage('Error', 'An unexpected error occurred'))
  }
}

// Mount dispatch routes (requires workspaceFromUrl middleware)
app.use(createDispatchRoutes({ installationTokenFor, recordsStore, dispatchQueueStore, dispatchTokenStore, workspaceFromUrl, userPreferencesStore, harbourFeedbackTokenStore, workspacePreferencesStore, dispatchPresetsStore, proxyTokenStore, workspaceOwnerCheck, getWorkspaceAccessToken, fetchIssueContext, workspaceHaltStore, taskModeStore, freeTierStore, accountStore, consumerHeartbeatStore, requestUsageStore, requestUsageLoader, leftoverStep }))

// Task-mode routes (LIN-2942): the ladder's client-side press record and the
// per-account per-task mode read.
app.use(createTaskModeRoutes({ taskModeStore, accountStore, workspaceFromUrl }))
app.use(createMilestoneFunnelRoutes({ taskModeStore, accountStore, accountWorkspaceStore, dispatchQueue: dispatchQueueCollection, dispatchHistory: dispatchHistoryCollection, closeOutEventsStore, workspaceFromUrl }))

// Workspace KPIs page (LIN-3689): one workspace's counts, next to Settings
// LIN-4201: the workspace KPIs read loads the window's request records, so the page is served from a per-workspace
// stale-while-revalidate cache (60 s, as /kpis), registered as per-key state below.
const workspaceKpisCollections = { dispatchQueue: dispatchQueueCollection, dispatchHistory: dispatchHistoryCollection, proxyEvents: proxyEventsCollection, agentStatus: agentStatusCollection, reportHistory: reportHistoryCollection, customPrompts: customPromptsCollection, closeOutEvents: db.collection('close-out-events'), kpiDailyRollup: kpiDailyRollupCollection }
const workspaceKpisCache = workspaceKpisCacheFor({ collections: workspaceKpisCollections, requestUsageLoader })
app.use(createWorkspaceKpisRoutes({ workspaceFromUrl, requestUsageLoader, workspaceKpisCache, collections: workspaceKpisCollections, getOpenRouterSource, getDeployInfo }))

// The ONE PR-state store (LIN-3311): the LIN-3251 cache,
// sliding 36/h GitHub budget and PR-state cache. The dashboard router
// below gets this instance, so the budget and the `repo#number` cache are shared.
const prStateStore = createPrStateStore()

// Mount proxy routes
// resolveWorkspaceAccess: looks up a workspace access token from active sessions
// AND recovers WHY a lookup failed, so callers can surface an actionable signal
// (LIN-417) instead of an opaque null. Returns { token, scope, reason, provider }:
//   ok               → token present (success path)
//   store_unreachable → session store find() threw (dyno booting post-deploy) — transient
//   session_expired   → a session referenced this workspace but its token expired — re-auth
//   not_connected     → no session references this workspace — never connected
//   token_ownerless   → the CALLER's own token carries no owner stamp (createdBy:
//                       null), so it can never resolve one. Split out of
//                       not_connected by LIN-1448 because the two are opposites —
//                       this one says nothing about the workspace, which is
//                       typically healthy and serving other tokens 200s in the
//                       same second, and its remedy is to re-issue the token, not
//                       to reconnect anything. Selection is unchanged (still fails
//                       closed, still never borrows); only the diagnosis moved.
//                       See LIN-1576 for what the collapsed code cost
//   owner_mismatch    → the owner has no live token, but a DIFFERENT account does. A
//                       SIGNAL, not a proof: it fires both when the owner account genuinely
//                       no longer holds this workspace (re-auth cannot fix it) and when the
//                       owner's own token merely lapsed while a legitimate colleague on the
//                       same workspace is live (re-auth CAN fix it). classifyWorkspaceFailure
//                       does not consult account identity to tell those two apart — see
//                       detectOwnerAccountMismatch and lib/errors.js's hedged owner_mismatch
//                       detail (LIN-1413). LIN-2231 built the same-human identity concept this
//                       family was missing (merge-on-proof account unification in
//                       AccountStore.mergeAccounts, canonical token-authority resolution in
//                       resolveCanonicalAccountId above) — it closes the accountId-FORK defect
//                       this reason's ambiguity traces back to, not this classification's own
//                       session-level signal, which stays exactly as uncertain as documented.
//   owner_signed_out  → the owner has no session row at all (not scoped to this workspace).
//                       Reclassified from not_connected: honest about the real remedy (sign
//                       in again, or issue a fresh token) instead of implying the workspace
//                       was never connected. Also a SIGNAL, not proof of permanent loss — see
//                       detectOwnerSignedOut and lib/errors.js's owner_signed_out detail
//                       (LIN-1506). Unreachable whenever owner_mismatch also fires — that
//                       reason wins the overlap; see classifyWorkspaceFailure's ordering.
// `scope` (LIN-1891) is the matched workspace's PROVIDER-STRUCTURED call scope,
// carried alongside — never instead of — the bare `token`. It is whatever
// getWorkspaceCallScope (lib/workspace.js) returns for that provider: the bare
// token verbatim for 'linear'/'local', `{token, repo}` for the github family,
// `{email, apiToken, site}` for a Jira Basic-auth binding. It is populated by
// the two lib/ modules that already hold the workspace row — the pure selector
// (lib/workspace-token-resolver.js) and doRefresh's github-family arm
// (lib/workspace-token-refresh.js) — and this function is a pure pass-through
// of it: no derivation logic here, on any of the three token-bearing returns or
// either cache write. `token` never changes meaning, so getWorkspaceAccessToken
// and every consumer reading `.token` is untouched by construction. The one
// substitution point is resolveProviderAccess (routes/proxy.js), which hands
// `scope ?? token` to provider.* — that is what lets the headless proxy/dispatch
// lane authenticate a github/jira workspace at all. Absent on
// the failure returns (they carry no token either).
//
// `provider` is the matched workspace's provider name (e.g. 'linear'), or null
// when no session referenced the workspace. It lets the session-less consumer
// proxy resolve the provider per workspace via getProviderForWorkspace (LIN-581),
// instead of hardwiring Linear. It is captured from any session that referenced
// the workspace — even one whose token expired — so the proxy's capability gate
// (which runs BEFORE the token check on writes) still sees the right provider.
// In test mode, returns { token: 'test-token', reason: 'ok' } for 'test-workspace'.
// Uses a short-lived cache (30s) to avoid scanning sessions on every proxy request.
// The cache only ever holds successes, so it never masks a failure reason.
//
// ownerAccountId (LIN-1366) scopes token selection to a single account — pass the
// UNSCOPED sentinel (the default) for the legacy owner-blind selection
// getWorkspaceAccessToken/routes/test.js still rely on. An explicit owner (incl.
// null, for a legacy proxy token with no creator) is forwarded verbatim to the
// pure selector in lib/workspace-token-resolver.js, which never lets one account
// borrow another's token. The cache is owner-keyed so a scoped lookup can never
// return a different owner's cached token.
const TOKEN_CACHE_TTL_MS = 30 * 1000; // 30 seconds
const workspaceTokenCache = createWorkspaceTokenCache({ ttlMs: TOKEN_CACHE_TTL_MS });

// LIN-1980: the suspect-credential registry. `routes/proxy.js`'s `logEvent`
// marks a fingerprint suspect on a provider-rejected 401; `resolveWorkspaceAccess`
// below (the only reader) consults it to decide whether to attempt a forced
// refresh. One shared instance so a mark made on the proxy lane is visible to
// the very next resolve — see createProxyRoutes's `rejectedCredentialRegistry` wiring.
const rejectedCredentialRegistry = createRejectedCredentialRegistry();
// LIN-2097: bounds the refresh-on-resolve branch's OAuth-exchange attempt rate
// once a frozen-expiry dead credential ages past the refresh buffer — see
// lib/refresh-on-resolve-gate.js's module doc for why this is a SEPARATE,
// unconditional cooldown rather than reuse of rejectedCredentialRegistry's
// isSuspect/shouldAttemptRefresh (that mark's TTL is shorter than how long a
// durably-dead credential can sit here, and this gate must keep applying after
// it ages out).
const refreshOnResolveGate = createRefreshOnResolveGate();
// LIN-1980 close-out, ledger item 2: the registry is per-process, so a mark made
// on one instance never reaches another and recovery latency scales with the
// instance count. Nothing in the repo records that count (no deploy manifest;
// production is Railway, which defaults to 1 replica unless explicitly scaled),
// so this line makes it directly countable in the log stream: one line per boot,
// carrying a stable per-process id. Distinct ids in the same window = distinct
// processes. Deliberately at the single production construction site rather than
// inside the factory, which unit tests build many times per run.
console.log('[rejected-credentials] registry init', JSON.stringify({ processId: randomUUID(), pid: process.pid }));

// LIN-1507: prompt (not 30s-fuzzy) cache eviction. Threaded into every
// session-destruction call site so a revoked session's cached token is gone
// immediately rather than served for up to TOKEN_CACHE_TTL_MS after the
// session row is deleted. Takes the pre-computed cache key (see
// workspaceTokenCacheKey) — this wrapper never derives a key itself.
function evictWorkspaceToken(key) {
  workspaceTokenCache.evict(key);
}

// LIN-3124 PR3 (S2/G3b): the ONE production connection refresher instance.
// Exactly one is created per process, so the single-flight Map keyed
// `conn:${connectionId}` (inside `createConnectionRefresher`) is the only
// registration on the connection path — outer entrants receive `refreshConnection`
// by injection and never coalesce themselves, so the LIN-1546 double-registration
// deadlock cannot recur. Dark at this checkpoint: no read arm calls it until the
// read cutover wires it into resolveWorkspaceAccess and the entrants. The
// `evict` closure fans cache eviction out over the connection's referents using
// the existing per-workspace cache-key helper.
// LIN-3124 PR3 (D4/S7): the per-referent eviction a Connection release fans
// out over its removed referents (`releaseConnectionCredential`'s `evict`).
const evictReferentFor = (accountId) => (urlKey) => evictWorkspaceTokenPair(evictWorkspaceToken, urlKey, accountId)

const refreshConnectionCredential = createConnectionRefresher({
  connectionStore,
  ownerCredentialStore,
  resolveProvider: getProviderForWorkspace,
  resolveExchange: refreshExchangeFor,
  refreshAccessToken,
  evict: (urlKey, ownerAccountId) => evictWorkspaceTokenPair(evictWorkspaceToken, urlKey, ownerAccountId),
  lifecycleEventStore: credentialLifecycleEventStore,
});

// LIN-3125 Phase 3: the registry-driven held-connection picker, mounted after
// the one connection refresher exists (it refreshes a stale held token before
// scope enumeration). It resolves `:provider` through the registry; every
// connection-store/credential capability — including the C1 reader and the D11
// predicate — is injected here, so the route imports no connection module.
app.use(createHeldConnectionRoutes({
  connectionStore,
  accountWorkspaceStore,
  listAuthorizedAccountConnections: listAuthorizedAccountConnectionsFor,
  heldConnectionCredentials,
  connectionBackedWritesEnabled,
  refreshConnection: refreshConnectionCredential,
  convertToConnectionBacked,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
  resolveWorkspaceUrlKey,
  workspaceStore,
  connectionRetry: { title: CONNECTION_RETRY_TITLE, message: CONNECTION_RETRY_MESSAGE },
}))

// LIN-1373: TTL-preserving persist-back for refresh-on-resolve. Deliberately
// NOT sessionStore.set() (lib/session-store.js's MongoSessionStore.set), which
// ALWAYS rewrites `expires` to now+30d on every write — routing a background
// agent's refresh through it would silently roll a continuously-polled
// session's TTL forward on every resolve, extending its credential-at-rest
// lifetime toward effectively permanent. That is the durable/no-TTL posture
// LIN-1367's `(c)` deferred; this writes only the refreshed session content,
// leaving the row's existing `expires` — and so the session's original
// 30-day-from-last-human-activity lifetime — untouched. This is the line that
// keeps LIN-1373 inside LIN-1367's settled `(b)` envelope.
//
// LIN-4660: the write goes through the session codec's `writeSessionContent`
// (lib/session-codec.js), which `$set`s ONLY `session` (never `expires`, never
// an upsert) and stores the encoder's copy: it runs the LIN-3124 PR2 D1
// backstop (sanitizeSessionForPersist: a connection-backed workspace never
// persists a credential; a legacy shape is untouched) and never stores the
// live session, which the headless refreshers keep using after this returns.
function persistSessionRow(sid, session) {
  return writeSessionContent(sessionsCollection, sid, session);
}

/**
 * LIN-3124 PR3 (D2/D7): the connectionId of a session workspace's ACTIVE
 * binding when it is connection-backed, else null. Used to route the refresh
 * entrants and the D5 gate onto the Connection.
 */
function activeConnectionIdForWorkspace(workspace) {
  return activeConnectionBackedBinding(workspace)?.connectionId ?? null;
}

// LIN-3124 PR3 (D7/D12/D5): the owner-scoped connection-first read arm and its
// re-keyed gate, built as one seam (lib/connection-credential.js) so every
// `readConnectionsByReferent` / `getByConnection` call lives there (D6(b′)) and
// the protected modules import none of it. Injected into resolveWorkspaceAccess
// and ensureValidToken below.
// LIN-4672: the one read that says whether the active binding's stored credential can be used or renewed. The request
// gate and both failure ladders below ask it, so they agree on "unreadable" (see createCredentialReadability).
const credentialReadability = createCredentialReadability({
  connectionStore,
  ownerCredentialStore,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
});
const connectionAccess = createConnectionAccess({
  connectionStore,
  ownerCredentialStore,
  refreshConnection: refreshConnectionCredential,
  resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
  selectOwnerSessionRow,
  normalizeProvider,
  fingerprintCredential,
  gate: refreshOnResolveGate,
  lifecycleEventStore: credentialLifecycleEventStore,
  bufferMs: TOKEN_REFRESH_BUFFER_MS,
  // LIN-4688: with the owner signed out, the arm reads Connections for the provider the urlKey registry remembers.
  rememberedProvider: async (urlKey) => (await workspaceStore.getRegistryEntry(urlKey))?.provider ?? null,
});

// LIN-3774: re-mint for a SECONDARY (non-active) connection-backed GitHub-family
// binding — proactively before it is read (fetchAndPrepareProjects and the
// /workspace/:urlKey freshness step) and reactively after a tagged 401
// (handleUnauthorizedError). The re-mint is the same connectionAccess seam the
// active-binding arms use; the write-back is per binding.
const secondaryRemint = createSecondaryBindingRemint({
  refreshConnectionForWorkspace: (...args) => connectionAccess.refreshConnectionForWorkspace(...args),
  applyRefreshed: rehydrateBindingAfterRefresh,
});

// CLOSED GAP (LIN-1885 research → fixed by LIN-1891). This resolver used to
// return a BARE token string regardless of provider, so the headless proxy/
// dispatch lane could not authenticate any provider whose credential is not a
// bearer token: a Jira Basic-auth binding needs `{email, apiToken, site}`, and
// the github family needs `{token, repo}`. A GitHub-backed proxy WRITE 500'd on
// that account. It now carries `scope` (see the block above) alongside `token`,
// sourced from getWorkspaceCallScope via the two lib/ modules that already hold
// the workspace row, and resolveProviderAccess (routes/proxy.js) substitutes it
// at the single provider-lane chokepoint.
//
// Two things this deliberately did NOT change, so a later reader does not
// mistake them for oversights. (1) No Jira-visible consumer-API behaviour: the
// capability gate fronts the credential on 21 of JiraProvider's 22 provider-lane
// sites (denyIfUnsupported → 422, or NotImplementedError → 500), so every gated
// route still returns exactly what it did before — the credential fix is
// necessary but not sufficient, and Jira's read surface lands with LIN-1886 and
// its successors. (2) The scalar `accessToken` mirror and the audit/image-proxy
// paths that read it (lib/workspace.js's mirror writers, routes/workspace-api.js
// → lib/audit.js) are untouched and out of this fix's remit — the cross-provider
// credential disclosure there is LIN-1899's, not closed by anything here.
async function resolveWorkspaceAccess(urlKey, ownerAccountId = UNSCOPED, { source } = {}) {
  // LIN-3323: the ONE success constructor for this resolver. Every route that
  // successfully resolves an owner credential returns through `grant`, so
  // `reason: 'ok'` is attached in exactly one place and a new success route
  // cannot forget it. This resolver has several success routes (test token,
  // cache, session scan, refresh-on-resolve, Connection-first arm) and they
  // previously each built their own answer; the Connection route's
  // `connectionResolveResult` (lib/connection-access.js) omitted the field, so
  // a valid owner login was reported as `refresh_error`. Failures keep their
  // own reason below (session_expired, owner_signed_out, …).
  const grant = (fields) => ({ ...fields, reason: 'ok' });

  // LIN-3335 R1: a kind-only `source` routes a non-primary-kind task to that
  // kind's binding (decision 6 / the P2 Keep list). The base cache key is
  // per-(urlKey, owner), NOT per-kind, so a Jira-source resolution must never be
  // read from or written to it — a Jira credential cached under the owner key
  // would be served to the next no-source (active-kind) read within the 30s TTL.
  // A source-bearing resolve therefore bypasses the cache entirely: nothing new
  // to evict, so the LIN-1507 eviction pair stays exhaustive. The no-source path
  // is byte-identical (still cached as before).
  const sourceScoped = typeof source === 'string' && source.length > 0;

  if (process.env.NODE_ENV === 'test' && urlKey === 'test-workspace') {
    // LIN-1980: this is a credential-bearing return path like every other
    // below (plan-review round 2, F2) — stamped so a test exercising the
    // per-route fingerprint plumbing under NODE_ENV=test never sees
    // `credentialFingerprint: undefined` on this short-circuit.
    return grant({ token: 'test-token', provider: 'linear', credentialFingerprint: fingerprintCredential('test-token') });
  }

  // LIN-2234 (L3 of the LIN-2231 design): canonicalize ownerAccountId BEFORE
  // the cache key — the single chokepoint every downstream consumer of this
  // function (the cache, selectOwnerWorkspaceToken, ownerCredentialStore,
  // detectOwnerAccountMismatch/classifyWorkspaceFailure, and
  // refreshOwnerWorkspaceToken) inherits automatically, with no other call
  // site changed. UNSCOPED is left untouched — it is a caller-side sentinel
  // for the legacy owner-blind path, never a real account id, and must never
  // be handed to AccountStore or turned into `null` (constraint 11).
  // `resolveCanonicalAccountId(null)` is a no-lookup no-op, so a legacy
  // ownerless token (explicit `null`, constraint 2's null-owner fail-closed
  // case) passes through unresolved just as before. A store failure here
  // (e.g. Mongo unreachable) is reported the same way the session lookup
  // below already reports one — store_unreachable, never a 500.
  if (ownerAccountId !== UNSCOPED) {
    try {
      ownerAccountId = await accountStore.resolveCanonicalAccountId(ownerAccountId);
    } catch (err) {
      console.error(`[workspace-access] canonical account resolution failed for ${urlKey}:`, err);
      return { token: null, reason: 'store_unreachable', provider: null, credentialFingerprint: null };
    }
  }

  const cacheKey = workspaceTokenCacheKey(urlKey, ownerAccountId);

  // Check cache first — the factory already applies TTL internally and
  // returns undefined on a miss/expiry, so only the freshness-vs-expiry
  // check (business logic, not cache mechanics) stays here. A source-bearing
  // resolve skips this entirely (LIN-3335 R1, see `sourceScoped` above).
  if (!sourceScoped) {
    const cached = workspaceTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + TOKEN_REFRESH_BUFFER_MS) {
      const cachedFingerprint = fingerprintCredential(cached.scope ?? cached.token);
      // LIN-1980: the cache-hit path needs the SAME suspect check the
      // session-scan path gets below (plan-review round 2 flagged this as the
      // easiest-to-miss edge — a suspect fingerprint can be sitting in the 30s
      // cache). `attemptSuspectCredentialRefresh` checks `isSuspect` (a sync,
      // no-IO lookup) before its caller-supplied `loadSessions` ever runs, so
      // the ordinary (non-suspect) hot path still never touches Mongo here.
      const recovered = await attemptSuspectCredentialRefresh({
        fingerprint: cachedFingerprint,
        urlKey,
        ownerAccountId,
        provider: cached.provider,
        // LIN-4660: through the session codec. `includeExpired` keeps this
        // scan exactly as it was (every row, expired-but-unswept included).
        loadSessions: () => readSessionRows(sessionsCollection, { includeExpired: true }),
      });
      if (recovered) {
        workspaceTokenCache.set(cacheKey, { token: recovered.token, expiresAt: recovered.expiresAt, provider: recovered.provider, scope: recovered.scope });
        rejectedCredentialRegistry.accept(cachedFingerprint, { supersededBy: recovered.credentialFingerprint, source: recovered.adoptSource });
        return grant({ token: recovered.token, provider: recovered.provider, scope: recovered.scope, source: CREDENTIAL_SOURCES.REFRESH_ON_RESOLVE, expiresAt: recovered.expiresAt, credentialFingerprint: recovered.credentialFingerprint });
      }
      return grant({ token: cached.token, provider: cached.provider, scope: cached.scope, source: CREDENTIAL_SOURCES.CACHE, expiresAt: cached.expiresAt, credentialFingerprint: cachedFingerprint });
    }
  }

  // Look up the access token from the sessions collection, scoped to
  // ownerAccountId (or owner-blind for UNSCOPED) via the pure selector.
  let connectionSummary = null;
  try {
    // LIN-4660: through the session codec; `includeExpired` keeps the scan
    // exactly as it was (every row, expired-but-unswept included).
    const sessions = await readSessionRows(sessionsCollection, { includeExpired: true });

    // LIN-3124 PR3 (D7/D12): connection-first arm. Owner-scoped only — an
    // UNSCOPED caller skips it entirely and runs the unchanged legacy scan
    // (D16/LIN-1448), and an arm result is never cached under the owner-blind
    // key. Falls through to the scan when no authorized Connection matches.
    if (ownerAccountId !== UNSCOPED) {
      const arm = await connectionAccess.resolveConnectionBackedAccess({ urlKey, ownerAccountId, sessions, source });
      if (arm?.result) {
        // LIN-3335 R1: `sourceScoped` resolutions are never cached (see above).
        if (!sourceScoped && arm.result.token) workspaceTokenCache.set(cacheKey, { token: arm.result.token, expiresAt: arm.result.expiresAt, provider: arm.result.provider, scope: arm.result.scope });
        // LIN-3323: a token-bearing arm result is a success and goes through
        // the one success constructor. A token-less arm result keeps its OWN
        // reason untouched.
        return arm.result.token ? grant(arm.result) : arm.result;
      }
      connectionSummary = arm?.connectionSummary || null;
    }

    const selected = selectOwnerWorkspaceTokenExcludingSuperseded(sessions, urlKey, ownerAccountId, rejectedCredentialRegistry);

    if (selected.token) {
      const selectedFingerprint = fingerprintCredential(selected.scope ?? selected.token);
      // LIN-1980: `sessions` is already loaded on this path, so recovery costs
      // no extra read beyond the forced-refresh round-trip itself.
      const recovered = await attemptSuspectCredentialRefresh({
        fingerprint: selectedFingerprint,
        urlKey,
        ownerAccountId,
        provider: selected.provider,
        loadSessions: () => Promise.resolve(sessions),
      });
      if (recovered) {
        if (!sourceScoped) workspaceTokenCache.set(cacheKey, { token: recovered.token, expiresAt: recovered.expiresAt, provider: recovered.provider, scope: recovered.scope });
        rejectedCredentialRegistry.accept(selectedFingerprint, { supersededBy: recovered.credentialFingerprint, source: recovered.adoptSource });
        return grant({ token: recovered.token, provider: recovered.provider, scope: recovered.scope, source: CREDENTIAL_SOURCES.REFRESH_ON_RESOLVE, expiresAt: recovered.expiresAt, credentialFingerprint: recovered.credentialFingerprint });
      }
      if (!sourceScoped) workspaceTokenCache.set(cacheKey, { token: selected.token, expiresAt: selected.expiresAt, provider: selected.provider, scope: selected.scope });
      return grant({ token: selected.token, provider: selected.provider, scope: selected.scope, source: CREDENTIAL_SOURCES.SESSION_SCAN, expiresAt: selected.expiresAt, credentialFingerprint: selectedFingerprint });
    }

    // LIN-1373 refresh-on-resolve, widened LIN-1524: the selector above only
    // ever READS sessions, so a headless proxy token stopped resolving the
    // instant its creator's Linear access token lapsed — only human web
    // activity (ensureValidToken, above) ever refreshed it. `selected.token`
    // is already known falsy here (we returned above if it were truthy), so
    // the predicate is really `ownerAccountId !== UNSCOPED` — written as
    // `!selected.token && ...` to state the intent at the call site: attempt
    // a durable refresh whenever no token resolved AND there's a single owner
    // to refresh on behalf of. LIN-1524 is what makes this reachable for
    // BOTH `session_expired` (a session row exists, expired) and
    // `not_connected` (no session row at all — e.g. after logout): Linear's
    // rotating credential now lives in the durable store regardless of which
    // one applies, so a bare `session_expired` gate would have wrongly kept
    // `not_connected` — the whole point of this ticket — falling straight to
    // a 503 forever. Never for UNSCOPED (legacy owner-blind) callers — there
    // is no single owner to refresh on behalf of. Any failure (nothing to
    // refresh, or the refresh itself failing) falls straight through to the
    // untouched classification below — never a 500, never cached.
    if (!selected.token && ownerAccountId !== UNSCOPED && (!connectionSummary || connectionSummary.ownerCount === 0)) {
      // LIN-2097: the durable record's own `token` is what identifies the
      // credential this branch is about to (re-)spend — NOT its `scope`
      // (for Linear, the durable record's `scope` is the Linear ORG id, an
      // opaque string that happens to also satisfy fingerprintCredential's
      // string branch, so fingerprinting it would silently hash the wrong
      // value and never match the fingerprint any other call site computes
      // for this same credential). A missing/tokenless record leaves
      // staleFingerprint null, and the gate always attempts in that case —
      // nothing durable to bound repeated exchanges against.
      const staleRecord = await ownerCredentialStore.get(ownerAccountId, urlKey, selected.provider);
      const staleFingerprint = staleRecord?.token ? fingerprintCredential(staleRecord.token) : null;
      if (refreshOnResolveGate.shouldAttempt(`${ownerAccountId}:${urlKey}`, staleFingerprint)) {
        try {
          const refreshed = await refreshOwnerWorkspaceToken({
            sessions,
            urlKey,
            ownerAccountId,
            refreshAccessToken,
            persistSession: persistSessionRow,
            resolveProvider: getProviderForWorkspace,
            // LIN-1887 Step 8: without this the headless durable arm is
            // Linear-only, so a Jira-OAuth workspace's proxy token simply stops
            // resolving between refreshes once the MAX_SAFE_INTEGER sentinel is
            // retired. Same map both human dispatches read, so a provider cannot
            // be refreshable in a browser and not on this lane.
            resolveExchange: refreshExchangeFor,
            store: ownerCredentialStore,
            lifecycleEventStore: credentialLifecycleEventStore
          });
          if (refreshed) {
            if (!sourceScoped) workspaceTokenCache.set(cacheKey, { token: refreshed.token, expiresAt: refreshed.expiresAt, provider: refreshed.provider, scope: refreshed.scope });
            return grant({ token: refreshed.token, provider: refreshed.provider, scope: refreshed.scope, source: CREDENTIAL_SOURCES.REFRESH_ON_RESOLVE, expiresAt: refreshed.expiresAt, credentialFingerprint: fingerprintCredential(refreshed.scope ?? refreshed.token) });
          }
        } catch (err) {
          console.error(`Token refresh-on-resolve failed for workspace ${urlKey}:`, err);
        }
      } else {
        // LIN-2236 (L5.1, refresh_skip branch 1/3): LIN-2097's 60s
        // refreshOnResolveGate suppressed this attempt — previously silent.
        credentialLifecycleEventStore.recordEvent({
          accountId: ownerAccountId, urlKey, provider: selected.provider,
          kind: CREDENTIAL_LIFECYCLE_EVENT_KINDS.REFRESH_SKIP,
          detail: { branch: 'cooldown-gate' }
        }).catch(err => console.error('Failed to record credential-lifecycle event:', err));
      }
    }

    // LIN-1413/LIN-1506: after the selector failed and refresh-on-resolve has
    // already been given its chance (both above), reclassify WHY no token
    // resolved into the most honest reason the session data supports —
    // owner_mismatch (a DIFFERENT account holds a live token for this
    // workspace) or owner_signed_out (the owner has no session row at all).
    // Neither is proof the owner lost the workspace, and ordering is
    // load-bearing (owner_mismatch wins any overlap) — see
    // classifyWorkspaceFailure's docstring in lib/workspace-token-resolver.js.
    const reason = classifyWorkspaceFailure({ sessions, urlKey, ownerAccountId, selectedReason: selected.reason, connectionSummary });

    // Diagnostic log on EVERY non-ok resolution (not just owner_mismatch, which
    // was the only case that logged before). A bare `not_connected` is genuinely
    // ambiguous — a null-owner token (createdBy:null) and an owner who is signed
    // in but has no session for THIS workspace (the multi-device fork) produce
    // the identical code — so without this breadcrumb a WORKSPACE_NOT_CONNECTED
    // incident is un-diagnosable from the logs. The summary is secret-safe: only
    // the caller's OWN owner id and public workspace slugs, never another
    // account's id or any token bytes (see describeWorkspaceResolution's privacy
    // contract; same boundary lib/errors.js enforces on the wire).
    const diag = describeWorkspaceResolution(sessions, urlKey, ownerAccountId);
    if (connectionSummary) {
      // D17: counts-only — never another account's id or any token bytes.
      diag.connection = { ownerCount: connectionSummary.ownerCount, otherLive: connectionSummary.otherLive };
    }
    console.warn(`[workspace-access] resolution failed`, {
      selectedReason: selected.reason,
      finalReason: reason,
      ...diag
    });

    // LIN-2236 (L5.1, owner_mismatch_503 kind): the durable twin of the
    // console.warn above, scoped to the specific reason L5.1 names — carries
    // the SAME diagnostic already computed for the log line, so this is a
    // durable copy, not new derivation. Fire-and-forget, same discipline as
    // routes/proxy.js's logEvent, since this sits on the hot resolve path.
    if (reason === 'owner_mismatch') {
      credentialLifecycleEventStore.recordEvent({
        accountId: ownerAccountId, urlKey, provider: selected.provider,
        kind: CREDENTIAL_LIFECYCLE_EVENT_KINDS.OWNER_MISMATCH_503,
        detail: diag
      }).catch(err => console.error('Failed to record credential-lifecycle event:', err));
    }

    // reason/provider are already the right shape for the workspaceUnavailable
    // 503 envelope — see lib/workspace-token-resolver.js. selected.token is
    // falsy on every path that reaches here, so there is no credential to
    // fingerprint.
    return { token: selected.token, reason, provider: selected.provider, credentialFingerprint: null };
  } catch (err) {
    console.error('Error looking up workspace access token:', err);
    return { token: null, reason: 'store_unreachable', provider: null, credentialFingerprint: null };
  }
}

/**
 * LIN-1980 suspect-credential recovery, LIN-2473 adopt-before-exchange.
 *
 * The logic lives in `lib/suspect-credential-refresh.js` and is unit-tested
 * there against the real modules (LIN-2473 review B3 — while it lived here it
 * was untestable, since this module connects to a database and starts
 * listening at import, so its only coverage was a copy in the test file).
 * This wrapper is the dependency injection and nothing else: every behaviour
 * — the UNSCOPED exclusion, the suspect gate, the adopt arm, the
 * `${ownerAccountId}:${urlKey}` cooldown scopeKey, the byte-identical
 * escalation — is defined in that module.
 */
async function attemptSuspectCredentialRefresh({ fingerprint, urlKey, ownerAccountId, provider, loadSessions }) {
  return attemptSuspectCredentialRefreshImpl({
    fingerprint,
    urlKey,
    ownerAccountId,
    provider,
    loadSessions,
    registry: rejectedCredentialRegistry,
    store: ownerCredentialStore,
    lifecycleEventStore: credentialLifecycleEventStore,
    refreshAccessToken,
    persistSession: persistSessionRow,
    resolveProvider: getProviderForWorkspace,
    resolveExchange: refreshExchangeFor,
    // LIN-3124 PR3 (D7): connection-backed suspect arms (authorize-first inside
    // the seam).
    adoptConnectionCredential: (args) => connectionAccess.adoptConnectionCredentialForUrlKey(args),
    refreshConnection: (args) => connectionAccess.refreshConnectionForSuspect(args),
    ownerHasConnection: (args) => connectionAccess.ownerHasConnection(args),
  });
}

// Thin wrapper preserving the token-only contract for existing callers
// (routes/test.js). Unchanged behaviour.
async function getWorkspaceAccessToken(urlKey, session = null) {
  // LIN-3124 PR3 (D16): a caller that HOLDS a session reads that session's own
  // hydrated connection credential (the same credential the browser lane
  // serves it), when live — never the owner-blind scan. `UNSCOPED` never
  // serves a Connection credential, so a caller without a session (or a legacy
  // workspace) takes the unchanged path below (LIN-1448).
  if (session) {
    const workspace = getWorkspaceByUrlKey(session, urlKey);
    if (workspace && activeBindingIsConnectionBacked(workspace)) {
      const credentials = readWorkspaceCredential(workspace);
      if (credentials?.token && typeof credentials.tokenExpiresAt === 'number' && credentials.tokenExpiresAt > Date.now() + TOKEN_REFRESH_BUFFER_MS) {
        return credentials.token;
      }
      return null;
    }
  }
  return (await resolveWorkspaceAccess(urlKey)).token;
}

// Short-lived in-process memo for the workspace issue set (LIN-632). The
// session-context drill-in fetches ALL of a workspace's projects+issues live
// from Linear; without this, every repeat drill-in (and the 5s observation poll
// behind it) refetched the whole workspace. A ~30s TTL is longer than the poll
// cadence so warm drill-ins reuse, but short enough to stay fresh. Keyed by
// workspace id (urlKey fallback). Bypassed in test mode (deterministic mock).
const WORKSPACE_ISSUES_MEMO_TTL_MS = 30 * 1000;
const workspaceIssuesMemo = createWorkspaceIssuesMemo({ ttlMs: WORKSPACE_ISSUES_MEMO_TTL_MS }); // LIN-4168: a per-key holder, see lib/workspace-issues-memo.js

// Load a workspace's canonical issue set (the dashboard session-context endpoint,
// LIN-593). Mirrors the Context API's data path: test-token workspaces read the
// Linear-shaped mock, real ones read through the provider. Returns [] defensively.
async function fetchWorkspaceIssues(workspace) {
  if (!workspace) return [];
  const isTestMode = isHermeticTestToken(workspace.accessToken);
  if (isTestMode) return testMockData.issues;

  const memoised = workspaceIssuesMemo.get(workspace);
  if (memoised) return memoised;
  const { issues } = await getProviderForWorkspace(workspace).fetchProjects(getWorkspaceCallScope(workspace));
  const result = issues || [];
  workspaceIssuesMemo.set(workspace, result);
  return result;
}

// Test-only reset for the memo above (LIN-2065): every local-provider E2E
// session shares one hardcoded `workspace.id` (routes/test.js's LOCAL_WS_UUID),
// so a spec that reseeds a materially different issue set within the 30s TTL
// of a prior local-provider fetch would otherwise read stale data. Cleared
// via /test/clear-workspace-issues-memo (routes/test.js) — the same
// explicit-reset pattern the other `/test/clear-*` routes already use.
function clearWorkspaceIssuesMemo() {
  workspaceIssuesMemo.clearAll();
}

// LIN-962: the off-session title-resolution glue (session scan → latest-expiring-
// token workspace pick → memoized fetchWorkspaceIssues → {identifier → title} map)
// lives in lib/workspace-title-resolver.js so its REAL wiring is unit-testable with
// a fake Linear client (not a reimplementation). Constructed with the real deps
// here; behaviour is byte-identical to the former inline functions.
const _workspaceTitleResolver = createWorkspaceTitleResolver({
  sessionsCollection,
  fetchWorkspaceIssues,
  // LIN-3124 PR3 (D7): the connection-first title arm (owner-scoped, live only).
  resolveConnectionBackedWorkspace: (args) => connectionAccess.resolveConnectionBackedWorkspace(args),
});

// Hoisted wrapper so the materializer wiring earlier in source order can reference
// `resolveWorkspaceTitles` (invoked only at write time, long after this const is
// assigned during module init). `ownerAccountId` (LIN-1986) is a thin passthrough —
// the materializer derives it from data already in scope at its own call site.
function resolveWorkspaceTitles(urlKey, ownerAccountId) {
  return _workspaceTitleResolver.resolveWorkspaceTitles(urlKey, ownerAccountId);
}

// getWorkspaceOpenRouterKey: thin server-env wrapper around the extracted resolver
// (lib/openrouter-key-resolver.js, LIN-1352). The `urlKey === 'test-workspace'`
// short-circuit is a server/test-env concern, not part of the resolver's identity,
// so it stays here rather than in the injectable seam (whose mandated signature
// omits urlKey). Authorization is already enforced by the workspace-scoped proxy
// token's creator binding.
async function getWorkspaceOpenRouterKey(urlKey, accountId) {
  if (process.env.NODE_ENV === 'test' && urlKey === 'test-workspace') {
    return null;
  }

  return resolveOpenRouterKey(userPreferencesStore, accountId);
}

// getWorkspaceNorthStar: thin server-env wrapper around the extracted resolver
// (lib/north-star-resolver.js, LIN-1810), mirroring getWorkspaceOpenRouterKey
// immediately above — same shape, same rationale for living here rather than
// in the injectable seam.
async function getWorkspaceNorthStar(urlKey, accountId) {
  if (process.env.NODE_ENV === 'test' && urlKey === 'test-workspace') {
    return '';
  }

  return resolveNorthStar(userPreferencesStore, urlKey, accountId);
}

// getNorthStarDocVersionForWorkspace (LIN-2254): same shape/rationale as
// getWorkspaceNorthStar immediately above, over the sibling doc-version map.
async function getNorthStarDocVersionForWorkspace(urlKey, accountId) {
  if (process.env.NODE_ENV === 'test' && urlKey === 'test-workspace') {
    return null;
  }

  return resolveNorthStarDocVersion(userPreferencesStore, urlKey, accountId);
}

// Ticket-closed closer (LIN-3366). `onTicketWrite` is the fast path the four
// ticket-write seams call (fire-and-forget). The polling sweep was retired in
// LIN-3399: a tracker-side close with no Harbour write is LIN-3403's, not ours.
// Closes rows and withdraws decisions only for a ticket whose state type is terminal.
// LIN-4671: the same write ends the waits it unblocks (`blocker-cleared`): each seam passes
// `readRelations` (`relationsReaderFor(provider, scope)`, built per write because only the
// seam holds the provider and the call scope); a provider without relations passes none.
const onTicketWrite = createOnTicketWrite({
  dispatchStore: dispatchQueueStore,
  recordsStore,
  sessionsFeedCache,
  agentStatusStore
})
// LIN-3756: records a merge on a Done write. Given to seam 1 (the proxy) and seam 2
// (the person's Done, LIN-3863); the task-page check route (seam 3) records itself,
// stop-at-PR only, as it did.
const recordPipelineMerge = createPipelineMergeRecorder({
  closeOutEventsStore,
  dispatchStore: dispatchQueueStore,
  recordsStore,
  installationTokenFor,
  resolveWorkspaceId: createSessionWorkspaceIdResolver({ sessionsCollection })
})
// LIN-4493 (John's ruling, link-account): listRecordPeople is the people a record can be addressed to, read from the
// names the tracker sign-in stored on each account's identity (lib/workspace-people.js).
// LIN-4494: one reader, built once, for the proxy, the task and project pages, Home's Waiting section and `?assignee=me`.
const listWorkspacePeople = createListWorkspacePeople({ workspaceStore, accountStore, accountWorkspaceStore })
const canonicalAccountIdOf = (accountId) => accountStore.resolveCanonicalAccountId(accountId)
app.use(createProxyRoutes({ proxyTokenStore, proxyEventStore, agentStatusStore, dispatchQueueStore, dispatchTokenStore, closeOutEventsStore, llmCallLogStore, harbourCommentsStore, recordsStore, changePrReaderFor, listRecordPeople: listWorkspacePeople, workspaceFromUrl, resolveWorkspaceAccess, getWorkspaceOpenRouterKey, getWorkspaceNorthStar, getNorthStarDocVersionForWorkspace, reportHistoryStore, workspacePreferencesStore, dispatchPresetsStore, freeTierStore, accountStore, rejectedCredentialRegistry, observerStateStore, savedChatStore, workspaceHaltStore, workspaceOwnerCheck, modelRoutingStore, livenessAlarmStore, onTicketWrite, recordPipelineMerge, consumerHeartbeatStore, requestUsageStore, requestUsageLoader, leftoverStep }))

// LIN-3098 S3: the runner kit (lib/runner-kit/*.mjs), public, for the served
// runner prompt to fetch and verify against its sha256 pins (routes/runner-kit.js).
app.use(createRunnerKitRoutes())

// LIN-4085: the public agent onboarding guide, /getting-started (HTML) and /getting-started.md.
app.use(createGettingStartedRouter())

// Mount workspace API routes (audit, prompts, recommendations, comments, images)
// LIN-3383: workspace-api, collective, dashboard, task-chat and flight-companion
// all receive the ONE hoisted `workspaceOwnerCheck` (never a second
// createWorkspaceOwnerCheck) for the owner-only runner enqueue gate.
app.use(createWorkspaceApiRoutes({ installationTokenFor, recordsStore, workspaceFromUrl, freeTierStore, getOpenRouterSource, userPreferencesStore, workspacePreferencesStore, customPromptsStore, reportHistoryStore, dispatchQueueStore, agentStatusStore, promptTraceStore, proxyTokenStore, harbourCommentsStore, ownerCredentialStore, accountStore, adoptConnectionCredential: (args) => connectionAccess.adoptConnectionCredential(args), closeOutEventsStore, workspaceOwnerCheck, onTicketWrite, recordPipelineMerge, loadTaskState: (args) => taskPageLoader.loadTaskState(args) }))

// Mount collective routes (experimental cross-project discussion — LIN-450).
// yapClient falls back to DEFAULT_YAP_BASE_URL (lib/yap-client.js) when YAP_BASE_URL is unset.
const yapClient = yapClientFromEnv()
app.use(createCollectiveRoutes({ workspaceFromUrl, dispatchQueueStore, proxyTokenStore, collectiveCharactersStore, collectivePresetsStore, yapClient, getOpenRouterSource, getDeployInfo, workspacePreferencesStore, workspaceOwnerCheck }))

// Mount dashboard routes (experimental combined realtime autopilot dashboard — LIN-509).
// Merges Mongo-only Loop reads across session.workspaces; Linear is hydrated lazily
// (drill-down only), never fanned out per poll.
// LIN-4168: the dashboard’s touched-task done cache, built here (not by the router’s default) so the key-state registry
// can reach the same instance the feed reads.
const dashboardTaskDoneCache = createTaskDoneCache();
// LIN-4553: the question card's task title when the feed's and the run page's own sources miss it: one issue read from the
// workspace's provider, bounded (lib/question-task-titles.js: capped per call, time-boxed, hits and misses cached). A provider
// with a test transport under the hermetic token has no tracker to ask (the dispatch factory's own rule, refusesHermeticToken);
// the local provider reads its own store. Per workspace key, so it is registered with the per-key reset below.
const questionTaskTitles = createQuestionTaskTitles({
  fetchTitle: async (workspace, ticket) => {
    if (!workspace) return null;
    const provider = getProviderForWorkspace(workspace);
    if (typeof provider?.fetchIssueContext !== 'function') return null;
    if (provider.testTransport && isHermeticTestToken(workspace.accessToken)) return null;
    const { issue } = (await provider.fetchIssueContext(getWorkspaceCallScope(workspace), ticket)) || {};
    // LIN-4708: the tracker's own state name from the same read (Linear, Jira, GitHub and local all give `state.name`), cached
    // beside the title for the Notes page; the question surfaces still read the title alone (titlesFor).
    return { title: issue?.title ?? null, state: typeof issue?.state?.name === 'string' ? issue.state.name : null };
  },
});
app.use(createDashboardRoutes({ installationTokenFor, questionTaskTitles, listPeople: (urlKey) => listWorkspacePeople(urlKey), workspaceFromUrl, dispatchQueueStore, agentStatusStore, observationSessionsStore, observationMaterializer, sessionsFeedCache, taskDoneCache: dashboardTaskDoneCache, runSummaryCacheStore, sessionSummaryCacheStore, runParagraphStore, recordsStore, proxyEventStore, freeTierStore, getWorkspaceAccessToken, fetchIssueContext, fetchWorkspaceIssues, getOpenRouterSource, getDeployInfo, workspacePreferencesStore, runProposalsStore, proxyTokenStore, readRunEvidence, prStateStore, workspaceOwnerCheck, requestUsageLoader, accountStore, readTaskFacts: (urlKey) => taskFacts.read(urlKey) }))

// Mount task-chat routes (experimental "talk to a task" conversation).
// Task Chat builds its catalog through the same createChatToolCatalog call the turn core makes for every surface.
app.use(createTaskChatRoutes({ installationTokenFor, workspaceFromUrl, freeTierStore, workspacePreferencesStore, getOpenRouterSource, getDeployInfo, savedChatStore, recordsStore, dispatchQueueStore, agentStatusStore, proxyTokenStore, runProposalsStore, workspaceOwnerCheck, accountStore }))

// Mount the task-edit page (LIN-1565) — the dedicated drill-down that replaces
// the inline edit form formerly hidden inside a tree row's Details panel. No
// feature flag: it is a drill-down page, gated only on the provider's ui.inlineEdit.
app.use(createTaskEditRoutes({ workspaceFromUrl, getOpenRouterSource, getDeployInfo }))

// Mount the task-create page (LIN-1973) — the dedicated drill-down that replaces
// the inline create form formerly rendered inline per-project. No feature flag:
// it is a drill-down page, gated only on the provider's ui.inlineCreate.
app.use(createTaskCreateRoutes({ workspaceFromUrl, getOpenRouterSource, getDeployInfo }))

// Mount the task page (LIN-3329) — one page per task, owner view: status, every
// session oldest-first, details. A drill-down, no feature flag.
// MUST mount after createTaskCreateRoutes: ISSUE_ID_REGEX accepts `new`, so
// `/task/:identifier` would otherwise swallow `/task/new`.
// `deriveRunWaiting` is injected (a lib/ loader must not import a route),
// and `enrichLoop` (lib/run-loop-state.js) beside it.
// LIN-4068 D4: the workspace issue set `/state` and the task page read, held per urlKey. Home's fetches write it through
// the holder's gate. The loader gets the holder's READ side only; the refresh trigger goes to the private task-page
// handlers alone (routes/task-page.js), never to the loader the public guest route shares (B2).
const taskFacts = createTaskFactsHolder()
const refreshTaskFacts = createTaskFactsRefresh({ holder: taskFacts, fetchAndPrepareProjects })
const writeTaskFacts = (urlKey, fetched, opts) => taskFacts.write(urlKey, fetched, opts)
// LIN-4648: Home, Backlog, Search and "see more" read their tracker data through this reader (`fetchPageProjects`), from
// the same holder, by entry key (urlKey, account, resolved team).
const readPageCopy = createPageCopyReader({ holder: taskFacts, refresh: refreshTaskFacts, fetchRawProjects })
// LIN-4648: a change made through Harbour (lib/tracker-changes.js, called after every successful tracker write) dirties
// every page copy of the workspace, and refreshes one key only: the writer's own unscoped copy, under the writer's own
// credential, when the write had the writer's workspace in hand (a session write). An agent API write holds a call scope,
// not a workspace, so it only dirties: the next page anyone opens is a live read under their own credential, which
// refreshes their copy (the plan's decision 7: the person's next page reads live after an agent write either way).
setWorkspaceChangeListener(createWorkspaceChangeHandler({ holder: taskFacts, refresh: refreshTaskFacts, servesPageCopy }))
// LIN-4168: the one per-key reset. Every seed seam calls it once per workspace it puts in the session. The holders it resets
// (task facts among them, refilled from the new seed for LIN-4110) are registered in lib/key-state-holders.js.
// LIN-4405: "Sessions on one clock". One reader over the task's own whole-life cost read (lib/task-cost-read.js) and
// its close-out events; the page load calls it through the loader, and both fragment routes (owner/member and guest)
// share one single-flight short cache over the stored-facts state read plus the same reader.
const readTaskTimeline = createTaskTimelineReader({ dispatchQueueStore, requestUsageLoader, closeOutEventsStore })
// The fragment cache is per workspace key, so it is registered with the per-key reset below; `taskPageLoader` is read
// when a fragment is first asked for, after it is built.
const timelineFragment = createTimelineFragmentReader({ loadTaskState: (args) => taskPageLoader.loadTaskState(args), readTaskTimeline })
const keyState = createKeyState();
registerKeyStateHolders(keyState, {
  taskFacts: { holder: taskFacts, refresh: refreshTaskFacts },
  workspaceIssuesMemo,
  sessionsFeedCache,
  taskDoneCaches: { dashboard: dashboardTaskDoneCache, dispatchGuard: dispatchGuardTaskDoneCache },
  workspaceTokenCache,
  rejectedCredentialRegistry,
  refreshOnResolveGate,
  installationTokenFor,
  workspaceKpisCache,
  timelineFragment,
  questionTaskTitles,
});
const taskPageLoader = createTaskPageLoader({ dispatchStore: dispatchQueueStore, agentStatusStore, readRunEvidence, prStateStore, installationTokenFor, closeOutEventsStore, recordsStore, enrichLoop, deriveRunWaiting, taskFacts: { read: taskFacts.read }, gatherTaskStates, readTaskTimeline })
// LIN-3833 / LIN-4016: Home's row states, assembled once for all three Home routes (lib/home-row-states.js): one lean
// loop read for the workspace, grouped by task. A viewer who is not the owner reads nothing and gets the tracker
// words alone; the owner reads the questions (Waiting on you, LIN-4735), and run state only with `runControls`. The states cover the Recent and project rows too, so a subtask that needs
// you is named on any opened row; In Progress's own states win for a task in both. `null` on a store failure, and each
// caller falls back to plain rows, so a store hiccup never breaks the page.
// LIN-4242: the Waiting on you reduction, shared by Home's page (above) and the live fragment route below.
const waitingStanding = createWaitingStanding({
  getLoopsForWorkspace, dispatchStore: dispatchQueueStore, agentStatusStore, enrichLoop,
  // LIN-4494: the person's open records ride on the same section (lib/home-row-states.js), canonical account first.
  recordsStore, canonicalAccountId: canonicalAccountIdOf,
  // LIN-4555: the people a quoted person id reads as, and the bounded title lookup the other card surfaces ask (finding-6d2b47e0).
  listPeople: (urlKey) => listWorkspacePeople(urlKey), questionTaskTitles,
})
const homeRowStates = createHomeRowStates({
  getLoopsForWorkspace, dispatchStore: dispatchQueueStore, agentStatusStore, enrichLoop, deriveRunWaiting,
  waitingStanding,
})
// LIN-4118: the server's reads for the shared Home-view gather (lib/home-pipeline.js). Built per call, so each route
// reads these bindings when it runs.
// LIN-4648: the pages' fetch is `fetchPageProjects`, which serves a held copy where the workspace's provider declares it.
const homePipelineDeps = () => ({ fetchPageProjects, orderIssuesForSwipe, homeRowStates, writeTaskFacts })
app.use(createTaskPageRoutes({
  workspaceFromUrl,
  getOpenRouterSource,
  getDeployInfo,
  loader: taskPageLoader,
  // LIN-3975: the owner or a member is read from the one hoisted owner seam.
  workspaceOwnerCheck,
  // LIN-3975: the chat proposals the run control stages for the owner.
  runProposalsStore,
  // LIN-4070 B: the private handlers' holder and refresh (the only place a refresh is started).
  taskFacts,
  refreshTaskFacts,
  // LIN-4104 D2: the owner's filled run button, read once per task page load (never on the /state poll).
  taskModeStore,
  accountStore,
  // LIN-4405: the "Sessions on one clock" fragment, shared with the guest route.
  timelineFragment,
  // LIN-4494: the Records section, for a signed-in owner or member (never a guest).
  recordsStore,
  // LIN-4532 (P2b): the open question records the owner is asked on this task (the question section), read with the dispatch rows.
  dispatchStore: dispatchQueueStore,
  // LIN-4554: the workspace's people, so a Records line names a person rather than printing their id.
  listPeople: (urlKey) => listWorkspacePeople(urlKey),
  // LIN-4555 (finding-6d2b47e0): the bounded title lookup every other card surface asks, for a question whose task the page cannot title.
  questionTaskTitles,
}))

// LIN-4494 (piece 3): a signed-in person's record writes from the task page, and the project page (its backlog and
// the two actions on it). Both write through the one checked pipeline (lib/records/writes.js), filed by the session's account.
app.use(createTaskRecordsRoutes({ workspaceFromUrl, recordsStore, accountStore, listPeople: listWorkspacePeople }))
app.use(createQuestionAnswerRoutes({ workspaceFromUrl, recordsStore, dispatchQueueStore, workspacePreferencesStore, proxyTokenStore, workspaceOwnerCheck, accountStore, listPeople: listWorkspacePeople }))
app.use(createProjectPageRoutes({ workspaceFromUrl, getDeployInfo, getOpenRouterSource, recordsStore, accountStore, listPeople: listWorkspacePeople }))
// LIN-4708: the Notes page (the owner's open notes, each with the check it asks for) and its make-a-task. Below signedOutGate, so
// default-deny refuses a signed-out request; the titles and tracker states come from the held set, then the bounded lookup.
app.use(createNotesPageRoutes({ workspaceFromUrl, getDeployInfo, getOpenRouterSource, recordsStore, accountStore, listPeople: listWorkspacePeople, questionTaskTitles, readTaskFacts: (urlKey) => taskFacts.read(urlKey) }))

// Mount the task share routes (LIN-3330) — the owner mint/list/revoke controls
// and the PUBLIC guest page at `/t/:token` (+ its stored-data `/t/:token/state`).
// The guest route reads the owner's task through the EXISTING owner-away
// credential path (`createGuestTaskAccess` → `resolveWorkspaceAccess`); `/t/` is
// exempt from PAT auto-login and token refresh via the shared predicate
// (`isAuthExemptPath` in `lib/guest-task-path.js`, which uses `isGuestTaskPath`).
// Mounted right after the task page, before the proxy default/legacy catch-alls.
app.use(createTaskShareRoutes({
  taskShareStore,
  loader: taskPageLoader,
  workspaceFromUrl,
  workspaceOwnerCheck,
  guestAccess: createGuestTaskAccess({ resolveWorkspaceAccess, getProviderForWorkspace }),
  getDeployInfo,
  timelineFragment,
}))

// Mount flight-companion routes (experimental prototype for LIN-751 realtime chat — LIN-922).
// LIN-2432 §A.12: mirrors createTaskChatRoutes' set above, minus savedChatStore
// (§A.11/LIN-2437's own concern — see routes/flight-companion.js's JSDoc for why
// it is deliberately not threaded here yet).
app.use(createFlightCompanionRoutes({ installationTokenFor, workspaceFromUrl, getOpenRouterSource, getDeployInfo, observerStateStore, freeTierStore, workspacePreferencesStore, recordsStore, dispatchQueueStore, agentStatusStore, proxyTokenStore, workspaceOwnerCheck, accountStore, listPeople: (urlKey) => listWorkspacePeople(urlKey) }))

// Mount passage-planner routes (experimental one-click kickoff prompt, Flight Companion parity — LIN-1849).
app.use(createPassagePlannerRoutes({ workspaceFromUrl, getOpenRouterSource, getDeployInfo }))

// LIN-3098 S4: the runner setup page, /workspace/:urlKey/runner — the UI mint of
// the runner credential plus the served runner prompt, phone-usable. Its owner
// state uses checkWorkspaceOwner (the runner mint's own seam), so the page and
// the mint can't disagree.
app.use(createRunnerSetupRoutes({ workspaceFromUrl, getOpenRouterSource, getDeployInfo, accountWorkspaceStore, accountStore }))

// Mount live-console routes (experimental ambient "watch the swarm" feed — LIN-1436).
app.use(createLiveConsoleRoutes({ workspaceFromUrl, agentStatusStore, dispatchQueueStore, proxyEventStore, getOpenRouterSource, getDeployInfo }))

// Mount ship-journey routes (experimental animated journey map — LIN-1675 P3).
// fetchRawProjects is the current-issue-state seam (LIN-4647: it passes allowCut, so a cut read renders with its notice,
// where fetchWorkspaceIssues throws past Jira's in-progress cap; its flat `issues`, not the prepared trees — see routes/ship-journey.js).
app.use(createShipJourneyRoutes({ workspaceFromUrl, reportHistoryStore, fetchRawProjects, getOpenRouterSource, getDeployInfo }))

// The Ship's Biscuit (experimental, LIN-818): flag-gated LLM-set newspaper — a
// deterministic edition model over the wired event stores + one editor-in-chief
// call → durable front page + index. Mirrors the free-tier/model wiring of the other gated AI routes.
// LIN-4500: landed work = merges (closeOutEventsStore) joined to tracker completions (fetchWorkspaceIssues),
// wired as Ship Journey is above.
app.use(createShipBiscuitRoutes({ workspaceFromUrl, freeTierStore, workspacePreferencesStore, getOpenRouterSource, getDeployInfo, observationSessionsStore, agentStatusStore, llmCallLogStore, closeOutEventsStore, fetchWorkspaceIssues, reportHistoryStore, shipBiscuitHistoryStore }))

/**
 * Resolve the team filter for a workspace-scoped request (LIN-2521).
 *
 * Lifted from the dashboard route (the one place this used to live) so all
 * five team-filterable routes — and the post-401 refresh/retry chain, which
 * threads the value each route resolves here rather than re-reading
 * `req.query.team` blindly — share one persist/restore rule instead of five
 * page-local copies.
 *
 * An explicit `?team=` param (including `all`) is the source of truth and is
 * persisted; when the param is absent we restore the prior selection so
 * leaving a workspace and returning preserves the filter. Best-effort:
 * persistence never blocks the page. `isPersistableTeamRef`'s cap (LIN-2025
 * F4) is carried unchanged here, not relaxed, as it goes from one call site
 * to five plus the retry path — it only bounds the store's shape; a
 * stale/unmatched value still self-corrects on every later read via the
 * membership check fetchAndPrepareProjects (or the roadmap route's own
 * matchTeamId) already runs.
 *
 * @param {import('express').Request} req
 * @param {Workspace} workspace
 * @returns {Promise<{teamId: string|null}>}
 */
async function resolveTeamSelection(req, workspace) {
  const rawTeam = req.query.team;
  let teamId = rawTeam && rawTeam !== 'all' ? rawTeam : null;

  const accountId = req.session.accountId;
  if (accountId) {
    if (rawTeam !== undefined) {
      const persistedTeamId = isPersistableTeamRef(teamId) ? teamId : null;
      userPreferencesStore.setSelectedTeam(accountId, workspace.urlKey, persistedTeamId)
        .catch(err => console.error('Failed to persist team selection:', err));
    } else {
      try {
        const remembered = await userPreferencesStore.getSelectedTeam(accountId, workspace.urlKey);
        if (remembered) teamId = remembered;
      } catch (err) {
        console.error('Failed to read remembered team selection:', err);
      }
    }
  }

  return { teamId };
}

/**
 * The assignee choice a page applies (LIN-4643), the remembered half that LIN-2526 left out: an explicit `?assignee=` is
 * the choice and, with `persist`, is remembered per person per workspace (`all` or blank clears it); with the param
 * absent the remembered choice is restored. Returns the raw choice (a name, `me`, or undefined for unfiltered) for
 * resolveAssigneeSelection to resolve, so a remembered `me` resolves fresh on every load. A remembered name that
 * matches nothing in the loaded set degrades to unfiltered downstream (the LIN-2550 applied-filter gate) and stays
 * remembered, so it applies again on the team that has it.
 *
 * Called by the pages that apply the filter: Home and /backlog persist; /api/home-rows only restores, so a stale
 * tab's fold fetch carrying an old `?assignee=` cannot overwrite a newer choice. Swipe, swim, ship and roadmap do not
 * call it: they ignore the assignee, and a restored `me` would cost a people read or viewer() call for nothing.
 * Best-effort, as the team's: persistence never blocks the page. A load carrying `?team=` and `?assignee=` persists
 * both at once; the store writes each as its own key, so neither is lost.
 *
 * @param {import('express').Request} req
 * @param {Workspace} workspace
 * @param {{persist: boolean}} options
 * @returns {Promise<string|string[]|undefined>}
 */
async function resolveAssigneeChoice(req, workspace, { persist }) {
  const rawAssignee = req.query.assignee;
  const accountId = req.session.accountId;
  if (!accountId) return rawAssignee;

  if (rawAssignee !== undefined) {
    if (persist) {
      userPreferencesStore.setSelectedAssignee(accountId, workspace.urlKey, rawAssignee)
        .catch(err => console.error('Failed to persist assignee selection:', err));
    }
    return rawAssignee;
  }
  try {
    const remembered = await userPreferencesStore.getSelectedAssignee(accountId, workspace.urlKey);
    if (remembered) return remembered;
  } catch (err) {
    console.error('Failed to read remembered assignee selection:', err);
  }
  return undefined;
}

// LIN-4494: the signed-in person's name as the workspace shows it (lib/workspace-people.js), read by their canonical account.
// Used by resolveAssigneeSelection's `me` name and by canFilterByMeFor (LIN-4644); a failed read is logged and gives null.
// LIN-4644: read once per request. Home and /backlog ask twice (is Me offered, and what does it resolve to), so the read's
// promise is kept on the request object (`req.storedPersonNameRead`) and the second ask reuses it. The refresh passes a bare
// `{ session, workspace }` object, which is its own request here.
function storedPersonNameOf(req) {
  if (!req.storedPersonNameRead) req.storedPersonNameRead = readStoredPersonName(req);
  return req.storedPersonNameRead;
}

async function readStoredPersonName(req) {
  if (!req.session?.accountId) return null;
  try {
    return await storedNameOf({ accountId: req.session.accountId, urlKey: req.workspace.urlKey }, {
      listPeople: listWorkspacePeople,
      canonicalAccountId: canonicalAccountIdOf,
    });
  } catch (err) {
    console.error('workspace people read failed resolving ?assignee=me:', err?.message || err);
    return null;
  }
}

/**
 * Resolve the assignee filter for a workspace-scoped request (LIN-2526).
 *
 * Resolves a raw choice and persists nothing; absent or `all` means
 * unfiltered ('all'). The choice is `rawAssignee`: the pages that apply the
 * filter (Home, /backlog, /api/home-rows) pass resolveAssigneeChoice's result,
 * which restores a remembered choice when the URL has none (LIN-4643); every
 * other caller leaves it to default to `?assignee=`. Called uniformly from all
 * team-filterable routes (dashboard-only wiring happens where the caller
 * decides whether to thread `resolvedAssigneeName` into
 * fetchAndPrepareProjects — see the `/` route below) so the shared post-401
 * refresh/retry chain, which always re-renders as the dashboard regardless of
 * which route triggered it, has a uniform assignee state to carry rather than
 * a special-cased one (F2).
 *
 * `me` degrades SILENTLY to unfiltered on two of its three failure paths:
 * the provider not supporting `viewer`, or `viewer()` itself throwing. The
 * third — the resolved display name matching no issue in the loaded set —
 * can't be detected here (no issues are loaded yet); it degrades the same
 * way downstream, in fetchAndPrepareProjects's filter seam.
 *
 * LIN-4644: on Jira, `me` is the signed-in person's stored sign-in name or
 * nothing (meIsStoredNameOnly, below): never `viewer()`, whose call scope is
 * the workspace credential's holder, not the person signed in. The Me row is
 * offered on exactly the same condition (canFilterByMeFor), so on Jira a
 * typed `?assignee=me` with no stored name is the only silent degrade left.
 *
 * @param {import('express').Request} req
 * @param {import('./lib/providers/interface.js').ProviderInterface} provider
 * @param {*} scope - the provider call scope (getWorkspaceCallScope's output)
 * @param {string|string[]|undefined} [rawAssignee] - the choice to resolve; defaults to `?assignee=`
 * @returns {Promise<{selectedAssignee: string, resolvedAssigneeName: string|null}>}
 */
async function resolveAssigneeSelection(req, provider, scope, rawAssignee = req.query.assignee) {

  if (!rawAssignee || rawAssignee === 'all') {
    return { selectedAssignee: 'all', resolvedAssigneeName: null };
  }

  if (rawAssignee === 'me') {
    if (viewerIsNotAPerson(provider)) {
      return { selectedAssignee: 'all', resolvedAssigneeName: null };
    }
    const storedNameOnly = meIsStoredNameOnly(provider);
    if (!storedNameOnly && !provider.supports('viewer')) {
      return { selectedAssignee: 'all', resolvedAssigneeName: null };
    }
    // LIN-4494: the signed-in person's name as the workspace shows it (lib/workspace-people.js) comes before the provider's
    // viewer, so Home and the other filtered pages read one name. An account with no stored name falls through to the viewer,
    // except on Jira (LIN-4644), where there is no fallback: the viewer there is the credential holder, not this person.
    if (req.session?.accountId) {
      const stored = await storedPersonNameOf(req);
      if (stored) return { selectedAssignee: 'me', resolvedAssigneeName: stored };
    }
    if (storedNameOnly) {
      return { selectedAssignee: 'all', resolvedAssigneeName: null };
    }
    try {
      const viewer = await provider.viewer(scope);
      const name = viewer?.name || null;
      if (!name) {
        return { selectedAssignee: 'all', resolvedAssigneeName: null };
      }
      return { selectedAssignee: 'me', resolvedAssigneeName: name };
    } catch (err) {
      console.error('provider.viewer() failed resolving ?assignee=me:', err);
      return { selectedAssignee: 'all', resolvedAssigneeName: null };
    }
  }

  return { selectedAssignee: rawAssignee, resolvedAssigneeName: rawAssignee };
}

// LIN-4644: the one rule for "Me". On Jira, Me is the signed-in person's stored sign-in name (the displayName Jira gave at
// sign-in, LIN-4493) or nothing, never `provider.viewer(scope)`: a Jira workspace's call scope is the credential holder's,
// so a member with no stored name would get the holder's tasks under their own "Me". Every other provider keeps the
// `supports('viewer')` gate with the stored name first and `viewer()` as the fallback (LIN-2526, LIN-4494), since there
// the viewer is the person's own credential. These sit inside the resolveAssigneeSelection slice the unit tests run in a
// vm (they bound it at the next docstring), so they use line comments and call nothing those tests do not stub.
function meIsStoredNameOnly(provider) {
  return provider?.name === 'jira';
}

// LIN-3092: a provider whose viewer() answers for an app, not a person (GitHub: the App's bot account Harbour writes as,
// declared by `viewerIsSignedInPerson: false`), never offers or resolves Me, stored name or not. GitHub had no viewer
// before LIN-3092 and so offered no Me; declaring one for the agent API must not turn a bot into anyone's Me.
function viewerIsNotAPerson(provider) {
  return provider?.viewerIsSignedInPerson === false;
}

// LIN-4644: whether the assignee filter offers a Me row. Home, /backlog and the post-401 refresh all ask here, so the
// refresh offers the same Me the page did. On Jira the row is offered exactly when it can be honoured (a stored name for
// the signed-in account); an account with none (signed in before LIN-4493) gets no row until its next sign-in.
async function canFilterByMeFor(req, provider) {
  if (viewerIsNotAPerson(provider)) return false;
  if (!meIsStoredNameOnly(provider)) return provider.supports('viewer');
  return Boolean(await storedPersonNameOf(req));
}


/**
 * Workspace project view - renders the interactive tree view.
 *
 * Query parameters:
 * - team: Optional team ID to filter issues by (or 'all' for all teams)
 * - assignee: Optional assignee name to filter issues by ('me' or 'all') — dashboard-only (LIN-2526); remembered per
 *   person per workspace when absent (LIN-4643, resolveAssigneeChoice)
 * - load: 'full' draws the whole page from the tracker read (LIN-4707). Without it, Home answers at once with its shell
 *   (lib/home-shell.js: no tracker call) and the browser fills the shell from this same URL with `load=full`
 *   (public/app.js initHomeFill). The full page is also what the live placement reads, what the post-401 refresh draws
 *   (lib/dashboard-refresh.js), and the shell's link for a reader without JavaScript.
 */
app.get('/workspace/:urlKey/', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace
  const deployInfo = getDeployInfo()

  // LIN-2521: shared persist/restore rule (5 routes + the refresh-retry path).
  const { teamId } = await resolveTeamSelection(req, workspace);

  // LIN-2526: dashboard-only assignee filter; LIN-4643: remembered per person per workspace, as the team is.
  const provider = getProviderForWorkspace(workspace);
  // LIN-4707: the choice is read (and a `?assignee=` remembered) on the shell too, so the fill's `load=full` read restores it.
  const assigneeChoice = await resolveAssigneeChoice(req, workspace, { persist: true });

  // LIN-4707: the shell. Everything above is a store read; resolveAssigneeSelection and canFilterByMeFor below can ask the
  // tracker (provider.viewer()), so they belong to the full page alone.
  if (req.query.load !== 'full') {
    try {
      return res.send(await renderHomeShell({
        renderPage, requestFeatureFlags, waitingStanding, readTaskFacts: (urlKey) => taskFacts.read(urlKey),
        customPromptsStore, readFilledRung, taskModeStore, accountStore, workspaceHaltStore,
      }, { req, workspace, deployInfo, openRouterSource: getOpenRouterSource(req) }));
    } catch (error) {
      console.error('Home shell error:', error);
      return res.status(500).send(renderErrorPage('Something went wrong', 'Could not load Home. Please try again.', {
        action: 'Try again',
        actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/`
      }));
    }
  }

  const assigneeState = await resolveAssigneeSelection(req, provider, getWorkspaceCallScope(workspace), assigneeChoice);
  const canFilterByMe = await canFilterByMeFor(req, provider);

  // Determine OpenRouter connection status for the rail's AI status
  const openRouterSource = getOpenRouterSource(req);

  try {
    // Load custom prompts (non-blocking, fallback to empty)
    let customPrompts = [];
    try {
      customPrompts = (await customPromptsStore.list(workspace.urlKey)).map(p => ({ id: p.id, name: p.name }));
    } catch (e) { /* non-fatal */ }

    // LIN-4115: Home's halt read, started beside the fetch and awaited before render. The poll path's bounded read
    // (lib/poll-halt.js) never rejects: on a timeout or error it falls back to the store's last-known halt.
    const haltRead = readHaltForPoll(workspaceHaltStore, workspace.urlKey, POLL_HALT_READ_TIMEOUT_MS);
    // LIN-4118: the shared gather and the one view build (lib/home-pipeline.js). The flags are read where the gather
    // reads them (after the top task), through this request. Route-specific reads stay in this route.
    const { fetched, featureFlags, homeStates, rowStates, homeTopTask, seedOnlyHome, homeView } = await gatherHomePage(homePipelineDeps(), {
      workspace,
      teamId,
      accountId: req.session.accountId,
      assigneeName: assigneeState.resolvedAssigneeName,
      resolveFlags: () => requestFeatureFlags(req),
    });
    const { recentActivityTrees, organizationName, teams, selectedTeamId, showSource, availableAssignees, appliedAssigneeName } = fetched;
    const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get('host')?.startsWith(h));
    // LIN-4104 D2: the filled run button, read once for this page load (never on the /state poll).
    const filledRung = await readFilledRung({ taskModeStore, accountStore, accountId: req.session?.accountId ?? null, urlKey: workspace.urlKey });
    // LIN-4024: Home renders the trimmed view (what needs you, what runs, what is next; the rest behind folds).
    const halt = await haltRead;
    const html = renderPage(homeView.trees, homeView.inProgressTrees, recentActivityTrees, organizationName, {
      teams,
      selectedTeamId,
      availableAssignees,
      rowStates,
      halt,
      rulingCount: homeStates?.rulingCount ?? 0,
      // LIN-4113: the desk's recent rows and Up next come from the same view as the rowData below.
      homeView,
      rowData: homeRowDataFor({ pageMode: 'home', urlKey: workspace.urlKey, homeView, rowStates }),
      copyFirstCard: featureFlags.runControls !== true && req.session.copyFirstCardDismissed !== true,
      filledRung,
      // LIN-2550: label the selector off the filter the render APPLIED. An
      // unmatched name (a stale `?assignee=` carried across a team change by
      // buildFilterUrl, `me` for a viewer with nothing assigned, an old
      // bookmark) degrades to the full board by design — so the toggle must
      // read `all` with it, not keep asserting a scope that was not applied.
      selectedAssignee: appliedAssigneeName ? assigneeState.selectedAssignee : 'all',
      canFilterByMe,
      workspaces: req.session.workspaces,
      workspace,
      openRouterSource,
      deployInfo,
      urlKey: workspace.urlKey,
      featureFlags,
      customPrompts,
      isLocalhost,
      showSource,
      // LIN-4658: the read's cut and failed lists, for the one notice (lib/components/read-notice.js).
      ...readCutOf(fetched),
      topTaskId: homeTopTask ? nodeKey(homeTopTask) : null,
      topTaskWhy: homeTopTask ? homeTopTask.why : [],
      topTaskOnboarding: seedOnlyHome,
      proxyDefault: req.session.proxyDefault
    });
    res.send(html);
  } catch (error) {
    console.error('Error fetching projects:', error);

    // Handle 401 Unauthorized - attempt refresh or remove workspace
    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    // Generic error - show a classified, self-diagnosing error page so an
    // upstream Linear-connectivity blip reads as transient ("try again"),
    // distinct from an internal bug, and carries a safe diagnostic to quote.
    console.error('Main route error:', error);
    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load your projects. Please try again or re-authenticate.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/`
    });
    res.status(500).send(html);
  }
})

// =============================================================================
// Workspace-Prefixed Dashboard Routes
// =============================================================================

/**
 * LIN-4119: the backlog page (`/workspace/:urlKey/backlog`), Home's project sections moved onto their own page. It shares
 * Home's gather (lib/home-pipeline.js) and renderer (renderPage, page mode `backlog`), so its rows, folds and filters are
 * Home's. Nothing links here yet (S3a-3 adds Home's link). Its 401 re-renders Home, as every route's does, and its
 * generic error page retries here.
 */
app.get('/workspace/:urlKey/backlog', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace
  const deployInfo = getDeployInfo()

  // LIN-2521: shared persist/restore rule for the team filter, as Home takes it.
  const { teamId } = await resolveTeamSelection(req, workspace);

  // LIN-2526: the assignee filter the project sections take (provider local reused, as the dashboard does);
  // LIN-4643: remembered and restored as Home does.
  const provider = getProviderForWorkspace(workspace);
  const assigneeChoice = await resolveAssigneeChoice(req, workspace, { persist: true });
  const assigneeState = await resolveAssigneeSelection(req, provider, getWorkspaceCallScope(workspace), assigneeChoice);
  const canFilterByMe = await canFilterByMeFor(req, provider);

  const openRouterSource = getOpenRouterSource(req);

  try {
    // Custom prompts feed the page's prompt options (non-blocking, fallback to empty), as Home reads them.
    let customPrompts = [];
    try {
      customPrompts = (await customPromptsStore.list(workspace.urlKey)).map(p => ({ id: p.id, name: p.name }));
    } catch (e) { /* non-fatal */ }

    // The shared gather and the one view build. No halt read here: the halt banner is Home's.
    const { fetched, featureFlags, homeStates, rowStates, homeTopTask, homeView } = await gatherHomePage(homePipelineDeps(), {
      workspace,
      teamId,
      accountId: req.session.accountId,
      assigneeName: assigneeState.resolvedAssigneeName,
      resolveFlags: () => requestFeatureFlags(req),
    });
    const { recentActivityTrees, organizationName, teams, selectedTeamId, showSource, availableAssignees, appliedAssigneeName } = fetched;
    const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get('host')?.startsWith(h));
    // LIN-4104 D2: the filled run button, read once for this page load, as Home reads it.
    const filledRung = await readFilledRung({ taskModeStore, accountStore, accountId: req.session?.accountId ?? null, urlKey: workspace.urlKey });
    const html = renderPage(homeView.trees, homeView.inProgressTrees, recentActivityTrees, organizationName, {
      pageMode: 'backlog',
      teams,
      selectedTeamId,
      availableAssignees,
      rowStates,
      rulingCount: homeStates?.rulingCount ?? 0,
      rowData: homeRowDataFor({ pageMode: 'backlog', urlKey: workspace.urlKey, homeView, rowStates }),
      filledRung,
      // LIN-2550: the same applied-filter gate Home uses, so a stale ?assignee= reads `all`.
      selectedAssignee: appliedAssigneeName ? assigneeState.selectedAssignee : 'all',
      canFilterByMe,
      workspaces: req.session.workspaces,
      workspace,
      openRouterSource,
      deployInfo,
      urlKey: workspace.urlKey,
      featureFlags,
      customPrompts,
      isLocalhost,
      showSource,
      // LIN-4658: the read's cut and failed lists, for the one notice (lib/components/read-notice.js).
      ...readCutOf(fetched),
      topTaskId: homeTopTask ? nodeKey(homeTopTask) : null,
      topTaskWhy: homeTopTask ? homeTopTask.why : [],
      proxyDefault: req.session.proxyDefault
    });
    res.send(html);
  } catch (error) {
    console.error('Error fetching backlog:', error);

    // Handle 401 Unauthorized - attempt refresh or remove workspace (re-renders Home, as every route does)
    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    // Generic error - the same classified error page as Home, retrying this page.
    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load the backlog. Please try again or re-authenticate.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/backlog`
    });
    res.status(500).send(html);
  }
})

/**
 * LIN-4024: the rows a Home fold opens: a project's Backlog, its Up next overflow, a started parent's folded
 * children, or the older recent rows. It runs the same fetch, filters and states as the page, so a fetched row is the
 * row the page would have rendered. Done tasks are never returned. Authorisation is the workspace's own, as /api/detail.
 * (LIN-4563: the `search` kind retired with Home's in-page search; search is GET /workspace/:urlKey/search.)
 *
 * Query: `kind` (see HOME_ROW_KINDS), `project` (backlog, up-next), `parent` (more-of-parent), `offset` (the page
 * start, paged kinds).
 * @returns {Object} { html, nextOffset, remaining, opts } - `opts` carries the row's subtask maps for the client
 */
app.get('/workspace/:urlKey/api/home-rows', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const kind = req.query.kind;
  if (!HOME_ROW_KINDS.includes(kind)) return badRequest.json(res, 'Unknown home-rows kind');
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const projectId = typeof req.query.project === 'string' ? req.query.project : null;
  const parentId = typeof req.query.parent === 'string' ? req.query.parent : null;
  if (kind !== 'more-of-parent' && kind !== 'recent' && !projectId) return badRequest.json(res, 'home-rows needs a project');
  if (kind === 'more-of-parent' && !parentId) return badRequest.json(res, 'home-rows needs a parent');

  const { teamId } = await resolveTeamSelection(req, workspace);
  const provider = getProviderForWorkspace(workspace);
  // LIN-4643: restore only. A fold on a bare-URL page filters as the page did; a stale tab's fold never overwrites.
  const assigneeChoice = await resolveAssigneeChoice(req, workspace, { persist: false });
  const assigneeState = await resolveAssigneeSelection(req, provider, getWorkspaceCallScope(workspace), assigneeChoice);
  try {
    // The page's own inputs, so these rows and the page's rows come from one filtered view of the workspace. The shared
    // gather (lib/home-pipeline.js) builds no view: homeRowsFor builds its own view once, as it always has. The gather
    // is also the third caller of the fetch, so it holds a complete set through the same write gate as Home's page load.
    const { fetched, trees, inProgressTrees, recentActivityTrees, orderedCards, featureFlags, homeStates, topTaskId } = await gatherHomeInputs(homePipelineDeps(), {
      workspace,
      teamId,
      accountId: req.session.accountId,
      assigneeName: assigneeState.resolvedAssigneeName,
      resolveFlags: () => requestFeatureFlags(req),
    });
    const { showSource } = fetched;
    const states = homeStates?.states ?? new Map();
    // LIN-4114: the same Waiting set the page's view was built with; it is read only for the owner (LIN-4735), run state only with run controls.
    const rows = homeRowsFor({ kind, projectId, parentId, offset, trees, inProgressTrees, recentActivityTrees, orderedCards, states, topTaskId, rulingRows: homeStates?.rulingRows ?? [] });
    const urlKey = workspace.urlKey;
    const ctx = homeRowsContext({ workspace, urlKey, featureFlags, rowStates: states, showSource });
    const html = renderHomeRowsHtml(rows.nodes, { section: rows.section, parentId: rows.parentId, ctx });
    const rowTree = [{ incomplete: rows.nodes, completed: [] }];
    res.json({
      html,
      nextOffset: rows.nextOffset,
      remaining: rows.remaining,
      // The per-row opts the page carries for its own rows (app.js merges them before the rows mount).
      opts: {
        rowData: rowDataByNodeKey({ urlKey, inProgressTrees: [], recentActivityTrees: [], projectTrees: rowTree, rowStates: states }),
      },
    });
  } catch (error) {
    if (isAuthError(error)) return unauthorized.json(res, 'Not authenticated');
    console.error('Home rows error:', error);
    return jsonError(res, 500, 'Could not load these rows');
  }
});

// LIN-4242: the live Waiting on you fragment. Owner only, by the page's own predicate (`featureFlags.owner === true`, LIN-4735):
// anyone else gets a 403 and no card text. It draws the section the page draws, over the same reduction (`waitingStanding`),
// and answers `{ html, count }` only. The client reads each key from the markup (a card's question id), so no keys here.
// Titles come from the held task facts when warm, so a card a refresh adds reads as the page reads it.
app.get('/workspace/:urlKey/api/home-waiting', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  try {
    const featureFlags = await requestFeatureFlags(req);
    if (featureFlags.owner !== true) return jsonError(res, 403, 'Waiting on you is for the workspace owner');
    // LIN-4549: each question's task title comes from the held issue set when it is warm (a read, no provider call); a cold set
    // leaves the card its identifier alone.
    const titlesOf = titlesFromHeld(taskFacts.read(workspace.urlKey));
    const { questions = [] } = await waitingStanding({ urlKey: workspace.urlKey, accountId: req.session.accountId, titlesOf, workspace });
    // LIN-4532 (finding-dca7ac9d): the question cards come in the fragment too, so a question asked after the page load is merged
    // in by the refresh (public/waiting-merge.js); `count` is the questions (waitingFragmentOf). LIN-4709: no notes, ever.
    res.json(waitingFragmentOf({ questions }, { urlKey: workspace.urlKey }));
  } catch (error) {
    if (isAuthError(error)) return unauthorized.json(res, 'Not authenticated');
    console.error('Home waiting error:', error);
    return jsonError(res, 500, 'Could not load Waiting on you');
  }
});

// =============================================================================

/**
 * Swipe page - mobile-first task card swiping with prompts.
 * Displays tasks as swipeable cards with integrated prompt generation.
 */
app.get('/workspace/:urlKey/swipe/:identifier?', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);

  // LIN-2521: shared persist/restore rule (5 routes + the refresh-retry path).
  const { teamId } = await resolveTeamSelection(req, workspace);
  // LIN-2526: resolved uniformly on all five routes (even though this page
  // never applies it) so the shared post-401 refresh tail — which always
  // re-renders as the dashboard — has a consistent assignee state to carry.
  const assigneeState = await resolveAssigneeSelection(req, getProviderForWorkspace(workspace), getWorkspaceCallScope(workspace));

  try {
    // Load custom prompts (non-blocking, fallback to empty)
    let customPrompts = [];
    try {
      customPrompts = (await customPromptsStore.list(workspace.urlKey)).map(p => ({ id: p.id, name: p.name }));
    } catch (e) { /* non-fatal */ }

    // Fetch projects and dispatched-session counts in parallel. The counts feed
    // each card's "Dispatched Sessions [N]" header (no per-card fetch). Counts
    // are non-critical — a store hiccup must never break the page, so fall back
    // to an empty map.
    const [fetched, allLoops] = await Promise.all([
      fetchAndPrepareProjects(workspace, teamId, null, null, { accountId: req.session.accountId }),
      getLoopsForWorkspace(workspace.urlKey, { dispatchStore: dispatchQueueStore, agentStatusStore, lean: true }).catch(() => [])
    ]);
    const { trees, inProgressTrees, recentActivityTrees, organizationName, teams, selectedTeamId } = fetched;
    const runCounts = buildRunCounts(allLoops);
    const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get('host')?.startsWith(h));
    const html = renderSwipePage(
      { projectTrees: trees, inProgressTrees, recentActivityTrees, organizationName },
      {
        deployInfo,
        urlKey: workspace.urlKey,
        openRouterSource,
        workspaces: req.session.workspaces,
        workspace,
        featureFlags: await requestFeatureFlags(req),
        customPrompts,
        initialIdentifier: req.params.identifier || null,
        isLocalhost,
        runCounts,
        teams,
        selectedTeamId,
        proxyDefault: req.session.proxyDefault,
        // LIN-4658: the read's cut and failed lists, for the one notice.
        ...readCutOf(fetched)
      }
    );
    res.send(html);
  } catch (error) {
    console.error('Swipe page error:', error);

    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load your tasks. Please try again.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/swipe`
    });
    res.status(500).send(html);
  }
});

/**
 * Swim page - requires authentication.
 * Displays tasks in horizontal swim lanes for sequencing and parallelism.
 * Prototype: not linked from navigation.
 */
app.get('/workspace/:urlKey/swim', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);
  // LIN-2521: shared persist/restore rule (5 routes + the refresh-retry path).
  const { teamId } = await resolveTeamSelection(req, workspace);
  // LIN-2526: resolved uniformly on all five routes (even though this page
  // never applies it) so the shared post-401 refresh tail — which always
  // re-renders as the dashboard — has a consistent assignee state to carry.
  const assigneeState = await resolveAssigneeSelection(req, getProviderForWorkspace(workspace), getWorkspaceCallScope(workspace));

  try {
    // Use swim sample data if session flag is set (for E2E tests/screenshots)
    const mockOverride = req.session.swimSample ? swimSampleData : null;
    const fetched = await fetchAndPrepareProjects(workspace, teamId, mockOverride, null, { accountId: req.session.accountId });
    const { trees, inProgressTrees, recentActivityTrees, organizationName, teams, selectedTeamId } = fetched;
    const html = renderSwimPage(
      { projectTrees: trees, inProgressTrees, recentActivityTrees, organizationName },
      {
        deployInfo,
        urlKey: workspace.urlKey,
        openRouterSource,
        workspaces: req.session.workspaces,
        workspace,
        featureFlags: await requestFeatureFlags(req),
        teams,
        selectedTeamId,
        // LIN-4658: the read's cut and failed lists, for the one notice.
        ...readCutOf(fetched)
      }
    );
    res.send(html);
  } catch (error) {
    console.error('Swim page error:', error);

    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load your tasks. Please try again.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/swim`
    });
    res.status(500).send(html);
  }
});

/**
 * Ship page - requires authentication.
 * Radial view: in-progress items at the centre, everything else orbiting by priority and sector.
 * Prototype: not linked from navigation.
 */
app.get('/workspace/:urlKey/ship', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);

  // Gate: ship is an experimental, in-development view surfaced via Settings
  // (LIN-496). When the flag is off, redirect to settings — mirrors collective.
  if (getFeatureFlags(req.session).ship !== true) {
    return res.redirect(settingsAreaUrl(workspace.urlKey, 'features'));
  }

  // LIN-2521: shared persist/restore rule (5 routes + the refresh-retry path).
  const { teamId } = await resolveTeamSelection(req, workspace);
  // LIN-2526: resolved uniformly on all five routes (even though this page
  // never applies it) so the shared post-401 refresh tail — which always
  // re-renders as the dashboard — has a consistent assignee state to carry.
  const assigneeState = await resolveAssigneeSelection(req, getProviderForWorkspace(workspace), getWorkspaceCallScope(workspace));

  try {
    // shipSample = dense fixture (8 projects, 6 WIP, ~36 cards) for density tests.
    // swimSample = leaner fixture reused from the swim view.
    const mockOverride = req.session.shipSample ? shipDenseSampleData
      : req.session.swimSample ? swimSampleData
      : null;
    const fetched = await fetchAndPrepareProjects(workspace, teamId, mockOverride, null, { accountId: req.session.accountId });
    const { trees, inProgressTrees, recentActivityTrees, organizationName, teams, selectedTeamId } = fetched;

    // Orientation mode (LIN-301): a pure read of the newest saved roadmap report
    // that actually carries bearings (LIN-1228) — no LLM call on the ship side
    // (see LIN-298). getLatest() would return the newest report regardless of
    // whether it has orientation, which hides the last known-good bearings
    // behind a degraded regenerated report (no north star / free tier / stream
    // failure save orientation: []); getLatestWithOrientation() skips those.
    // The client maps the saved bearings to angles; absence (no report has ever
    // had bearings) just leaves the toggle inert.
    const latestReport = await reportHistoryStore.getLatestWithOrientation(workspace.urlKey);

    const html = renderShipPage(
      { projectTrees: trees, inProgressTrees, recentActivityTrees, organizationName },
      {
        deployInfo,
        urlKey: workspace.urlKey,
        openRouterSource,
        workspaces: req.session.workspaces,
        workspace,
        featureFlags: await requestFeatureFlags(req),
        orientation: latestReport?.orientation || [],
        orientationMeta: latestReport
          ? { generatedAt: latestReport.generatedAt, northStar: latestReport.northStar, model: latestReport.model }
          : null,
        teams,
        selectedTeamId,
        // LIN-4658: the read's cut and failed lists, for the one notice.
        ...readCutOf(fetched)
      }
    );
    res.send(html);
  } catch (error) {
    console.error('Ship page error:', error);

    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load your tasks. Please try again.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/ship`
    });
    res.status(500).send(html);
  }
});

/**
 * Roadmap page - requires authentication.
 * Displays projected timeline, velocity, critical paths, and AI narrative.
 */
app.get('/workspace/:urlKey/roadmap', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);
  const featureFlags = await requestFeatureFlags(req);

  if (!featureFlags.roadmap) {
    return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/`);
  }

  // LIN-2521: shared persist/restore rule (5 routes + the refresh-retry path).
  const { teamId } = await resolveTeamSelection(req, workspace);
  // LIN-2526: resolved uniformly on all five routes (even though this page
  // never applies it) so the shared post-401 refresh tail — which always
  // re-renders as the dashboard — has a consistent assignee state to carry.
  const assigneeState = await resolveAssigneeSelection(req, getProviderForWorkspace(workspace), getWorkspaceCallScope(workspace));

  try {
    // Fetch raw data — roadmap needs raw issues for velocity/queue calculations.
    // In test mode the mock 'test-token' can't reach real Linear, so honor the
    // same testMockData arm fetchAndPrepareProjects and the dispatch route use.
    // LIN-409 migrated the roadmap *e2e* happy-path to a genuine 'local' provider
    // session and dropped this arm from the route; the visual maker deliberately
    // stays on the test-token mock fixtures (not local), so without it this route
    // auth-errors and the roadmap baseline silently captured the landing page.
    const isTestMode = isHermeticTestToken(workspace.accessToken);
    const provider = getProviderForWorkspace(workspace);
    const scope = getWorkspaceCallScope(workspace);
    // LIN-2025: resolve teamId against the workspace's actual team list
    // (graceful drop-to-unscoped on no match), replacing the UUID format
    // gate. This route doesn't go through fetchAndPrepareProjects, so it
    // needs its own team fetch — kept inside the same isTestMode arm as the
    // projects fetch below, so a test-token session never issues a real
    // provider call (that would break the roadmap.spec.js LIN-1034
    // regression guard's test-token coverage).
    //
    // LIN-2522: unconditional on teamId presence (previously gated, so an
    // unfiltered roadmap load had no team list to render a selector from —
    // matchTeamId's own `if (!rawTeamId) return null` already makes a null
    // teamId a no-op, so the old presence guard bought nothing but the
    // missing list). Known accepted cost: a real added provider round trip
    // on a genuine unfiltered roadmap load — deliberate and bounded.
    const teams = isTestMode ? testMockTeams : await provider.fetchTeams(scope);
    const resolvedTeamId = matchTeamId(teams, teamId);
    // LIN-4658: `allowCut`, because this page draws the one notice from the read's lists (below): Jira's in-progress cap
    // cuts and is named instead of failing the page.
    const read = isTestMode
      ? testMockData
      : await provider.fetchProjects(scope, resolvedTeamId, { allowCut: true });
    const { organizationName, projects, issues } = read;

    // Build roadmap model from deterministic layer
    const roadmapModel = buildRoadmapModel(projects, issues);

    const html = renderRoadmapPage(
      { roadmapModel, organizationName },
      {
        deployInfo,
        urlKey: workspace.urlKey,
        openRouterSource,
        workspaces: req.session.workspaces,
        workspace,
        featureFlags,
        availableModels: suggestedModels(),
        teams,
        selectedTeamId: resolvedTeamId,
        // LIN-4658: the read's cut and failed lists, for the one notice.
        ...readCutOf(read)
      }
    );
    res.send(html);
  } catch (error) {
    console.error('Roadmap page error:', error);

    if (isAuthError(error)) {
      return handleUnauthorizedError(workspace, req.session, teamId, assigneeState, openRouterSource, res, error);
    }

    const html = renderUpstreamAwareErrorPage(error, {
      defaultMessage: 'Could not load your roadmap. Please try again.',
      action: 'Try again',
      actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/roadmap`
    });
    res.status(500).send(html);
  }
});

/**
 * Operator Dashboard page - requires authentication.
 * Displays workspace audit and health check functionality.
 */
app.get('/workspace/:urlKey/audit', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);

  const html = renderAuditPage(workspace.name || 'Workspace', {
    deployInfo,
    urlKey: workspace.urlKey,
    openRouterSource,
    workspaces: req.session.workspaces,
    featureFlags: await requestFeatureFlags(req)
  });
  res.send(html);
});

// GET /workspace/:urlKey/settings[/:area] and providerNoticeFromQuery live in routes/settings.js (LIN-3846).

/**
 * Prompts page - requires authentication.
 * Displays all prompt templates organized by category.
 */
app.get('/workspace/:urlKey/prompts', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);

  const html = renderPromptsPage(workspace.name || 'Workspace', {
    deployInfo,
    urlKey: workspace.urlKey,
    openRouterSource,
    workspaces: req.session.workspaces,
    featureFlags: await requestFeatureFlags(req)
  });
  res.send(html);
});

/**
 * Custom Prompts page - requires authentication.
 * Allows users to create, edit, and delete custom prompt templates.
 */
app.get('/workspace/:urlKey/prompts/custom', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);

  // Load user's custom prompts
  let customPrompts = [];
  try {
    customPrompts = await customPromptsStore.list(workspace.urlKey);
  } catch (e) {
    // Non-fatal: page works without existing prompts
  }

  const html = renderCustomPromptsPage(workspace.name || 'Workspace', {
    customPrompts,
    deployInfo,
    urlKey: workspace.urlKey,
    openRouterSource,
    workspaces: req.session.workspaces,
    featureFlags: await requestFeatureFlags(req)
  });
  res.send(html);
});

/**
 * Dispatch page - requires authentication and dispatch feature flag.
 * Displays dispatch prompt, queue, tokens, and history.
 */
app.get('/workspace/:urlKey/dispatch', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);
  const featureFlags = await requestFeatureFlags(req);

  // LIN-3849: no switch to gate on any more. The page stays reachable by URL
  // for a member, read-only: the send controls render only when
  // `featureFlags.runControls` is set, and the enqueue API's owner gate is unchanged.

  const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get('host')?.startsWith(h));

  // Workspace-wide dispatch defaults (LIN-1094), used only for the model/harness
  // placeholder nicety (LIN-1096) — non-load-bearing, so a failed read just
  // leaves the controls with generic placeholders.
  let dispatchDefaults = { model: null, harness: null, effort: null };
  try {
    // LIN-3857 (D3): the prefill must not promise an effort the default harness ignores.
    dispatchDefaults = prefillDefaults(await resolveDispatchDefaults({ urlKey: workspace.urlKey, store: workspacePreferencesStore }));
  } catch (e) {
    // Non-fatal
  }

  // LIN-3952 item 6: the No job suggestion moved here from Settings › Models, with the same stored value and the same save
  // (`back=dispatch` returns a refusal here). It is not load-bearing for this page, so a failed read leaves the section out.
  let noJobHtml = '';
  try {
    const table = await modelRoutingStore.getTable(workspace.urlKey);
    const catalog = await getModelCatalog({ mock: shouldMockAi(workspace) });
    noJobHtml = noJobBody({ urlKey: workspace.urlKey, table, catalog, notice: noJobNoticeOf(req.query) });
  } catch (e) {
    // Non-fatal: the section is absent this load.
  }

  const html = renderDispatchPage(workspace.name || 'Workspace', {
    deployInfo,
    urlKey: workspace.urlKey,
    openRouterSource,
    workspaces: req.session.workspaces,
    featureFlags,
    isLocalhost,
    dispatchDefaults,
    proxyDefault: req.session.proxyDefault,
    noJobHtml
  });
  res.send(html);
});

/**
 * Proxy page - requires authentication (key tools are always on, LIN-3849).
 * Displays proxy token management, agent prompt, and event log.
 */
app.get('/workspace/:urlKey/proxy', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const deployInfo = getDeployInfo();
  const openRouterSource = getOpenRouterSource(req);
  const featureFlags = await requestFeatureFlags(req);

  const html = renderProxyPage(workspace.name || 'Workspace', {
    deployInfo,
    urlKey: workspace.urlKey,
    openRouterSource,
    workspaces: req.session.workspaces,
    featureFlags,
    baseUrl: publicOrigin(req)
  });
  res.send(html);
});

/**
 * LIN-4562: the search page. The rail's search field and the phone band's Search link come here from every page. It finds
 * tasks across the whole workspace, open first and then done (`searchTasks`, lib/home-rows.js), from the same prepared
 * trees Home reads, unfiltered by team or assignee: a filter belongs to the page it narrows, and search is the workspace.
 * An empty `q` renders the page with its field and no results, without reading the tracker.
 */
app.get('/workspace/:urlKey/search', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, SEARCH_MAX_LENGTH).trim() : '';
  const featureFlags = await requestFeatureFlags(req);
  const page = {
    q,
    urlKey: workspace.urlKey,
    workspaceName: workspace.name || 'Workspace',
    workspaces: req.session.workspaces,
    featureFlags,
    openRouterSource: getOpenRouterSource(req),
    deployInfo: getDeployInfo(),
  };
  if (!q) return res.send(renderSearchPage(page));
  try {
    // Every project, unfiltered and untrimmed (no `slim`: search matches descriptions too); urlKey null like the other
    // non-dashboard reads, so no Periodicals group is drawn in (searchTasks skips it either way).
    // LIN-4648: through the page reader, so a Jira workspace's search is served from the account's unscoped copy (a
    // provider that declares `pageCopy` ignores `slim`, so the copy Home holds is the read Search makes).
    const fetched = await fetchPageProjects(workspace, null, null, null, { accountId: req.session.accountId });
    // LIN-4658: the read's cut and failed lists, so a match the read did not reach is never missing without a word.
    res.send(renderSearchPage({ ...page, workspace, ...readCutOf(fetched), result: searchTasks({ q, trees: fetched.trees }) }));
  } catch (error) {
    if (isAuthError(error)) return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/`);
    console.error('Search error:', error);
    res.status(500).send(renderSearchPage({ ...page, notice: 'Search could not read this workspace just now. Try again.' }));
  }
});

// The Models page's writes (POST …/settings/models/changes, …/presets and …/presets/:id/apply) live in
// routes/settings-model.js and write through the model-routing store (LIN-3853, LIN-3855).
app.use(createSettingsModelRoutes({ workspaceFromUrl, modelRoutingStore }))
app.use(createSettingsRouter({
  workspaceFromUrl, getOpenRouterSource, getDeployInfo, userPreferencesStore, workspacePreferencesStore,
  llmCallLogStore, promptTraceStore, accountStore, requestFeatureFlags,
  getWorkspaceFeatures, setWorkspaceFeature, getModelCatalog, shouldMockAi, suggestedModels,
  getProvider, getProviderForWorkspace, getBindingsForWorkspace, getBindingCredentials, isActiveBinding,
  dispatchPresetsStore, proxyTokenStore, dispatchTokenStore, proxyEventStore, workspaceHaltStore,
  workspaceChangeLogStore, modelRoutingStore, workspaceOwnerCheck, dispatchStore: dispatchQueueStore, requestUsageLoader
}))

// POST /settings/workspace-features (periodic reviews, agents-can-change-models) lives in routes/settings.js
// (LIN-3846): both are for everyone, so it asks why and logs. It was routes/settings-workspace-features.js
// for a moment (LIN-3854); that module is folded into the Settings router so there is one writer.

/**
 * Toggle a feature flag on or off.
 * Accepts { feature, enabled } in body.
 * Saves to session and persists to UserPreferencesStore.
 */
app.post('/workspace/:urlKey/settings/features', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const { feature, enabled } = req.body;

  // Validate feature key
  if (!feature || !isValidFeatureKey(feature)) {
    return badRequest.json(res, 'Invalid feature key');
  }

  const isEnabled = enabled === 'true' || enabled === true;

  // Save to session
  if (!req.session.features) {
    req.session.features = {};
  }
  req.session.features[feature] = isEnabled;

  try {
    await saveSession(req.session);
  } catch (err) {
    console.error('Failed to save feature toggle:', err);
    return res.status(500).send(renderErrorPage('Settings Error', 'Failed to save feature toggle. Please try again.', {
      action: 'Back to settings',
      actionUrl: settingsAreaUrl(workspace.urlKey, 'features')
    }));
  }

  // Best-effort persist to user preferences store for cross-device sync.
  // Non-fatal: session is the authoritative source; preferences are for convenience
  // across devices. If this fails, the toggle still works for the current session.
  if (req.session.accountId) {
    try {
      const existingPrefs = await userPreferencesStore.getUserPreferences(req.session.accountId);
      const existingFeatures = existingPrefs.features || {};
      await userPreferencesStore.saveUserPreferences(req.session.accountId, {
        ...existingPrefs,
        features: {
          ...existingFeatures,
          [feature]: isEnabled
        }
      });
    } catch (err) {
      console.error('Failed to persist feature toggle to preferences store:', err);
    }
  }

  // AJAX requests get JSON; regular form submissions get redirect
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    res.json({ ok: true, feature, enabled: isEnabled });
  } else {
    res.redirect(settingsAreaUrl(workspace.urlKey, 'features'));
  }
});

/**
 * Set the global light/dark theme preference (LIN-785).
 *
 * Mirrors the feature-toggle handler above: validate, write the session, set the
 * pre-paint `theme` cookie (the transport the shared shell reads before paint),
 * best-effort persist to UserPreferencesStore for cross-device durability, then
 * JSON for XHR / redirect for a plain form submit. Accepts { theme } in the body.
 */
app.post('/workspace/:urlKey/settings/theme', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const { theme } = req.body;

  if (!VALID_THEMES.includes(theme)) {
    return badRequest.json(res, 'Invalid theme');
  }

  // Session + the pre-paint cookie are the authoritative, immediate path.
  req.session.theme = theme;
  try {
    await saveSession(req.session);
  } catch (err) {
    console.error('Failed to save theme preference:', err);
    return serverError.json(res, 'Failed to save theme preference');
  }
  setThemeCookie(res, theme);

  // Best-effort durable persist for cross-device sync (non-fatal: the cookie +
  // session already carry the choice for this device/session).
  if (req.session.accountId) {
    try {
      const existingPrefs = await userPreferencesStore.getUserPreferences(req.session.accountId);
      await userPreferencesStore.saveUserPreferences(req.session.accountId, {
        ...existingPrefs,
        theme
      });
    } catch (err) {
      console.error('Failed to persist theme preference to preferences store:', err);
    }
  }

  // AJAX requests get JSON; regular form submissions get redirect
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    res.json({ ok: true, theme });
  } else {
    res.redirect(settingsAreaUrl(workspace.urlKey, 'account'));
  }
});

/**
 * Set the account's proxy-default preference (LIN-2944 P3, addendum 15).
 *
 * The handler lives in lib/settings-proxy-default.js so its write path is
 * unit-testable (review a6be902a R2). It mirrors the theme route above:
 * validate, write the session (authoritative), best-effort persist to
 * UserPreferencesStore (top-level `prefs.proxyDefault`) when an account is
 * present, then JSON for XHR / redirect for a plain form submit. The client's
 * `+proxy` toggle POSTs here fire-and-forget; unset session values mean ON
 * (addendum 16), so this route only ever records an explicit choice.
 */
app.use(createProxyDefaultRoute({ workspaceFromUrl, userPreferencesStore, saveSession }));

// LIN-3833: "Got it" on Home's copy-first card. A per-account flag, dismissed for good (lib/settings-copy-first-card.js).
app.use(createCopyFirstCardRoute({ workspaceFromUrl, userPreferencesStore, saveSession }));

// =============================================================================
// Provider management (LIN-634)
// =============================================================================
//
// Full POST→redirect forms (NOT the XHR feature-toggle flow) that manage a
// workspace's provider bindings over the LIN-562 binding seams. Every mutation of
// the session-backed bindings is persisted with saveSession. The interactive
// add-source linking (GitHub OAuth, the generic oauthIntent.mode:'existing'
// find-or-create branch) is blocked on LIN-541/544 and only scaffolded here.

/**
 * Remove one provider binding from the active workspace. Uses unlinkProvider
 * (per-binding) — never removeWorkspace, which would delete the whole workspace.
 */
app.post('/workspace/:urlKey/settings/providers/remove', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const settingsUrl = settingsAreaUrl(workspace.urlKey, 'sources');
  const { provider, scope } = req.body;

  if (!provider || !scope) {
    return res.redirect(`${settingsUrl}?provider_error=invalid`);
  }

  // LIN-1524 close-out Finding #2: unlinkProvider no-ops on an unmatched
  // (provider, scope) — it returns `workspace` unchanged in both the removed
  // and no-op cases, so its return value carries no removal signal.
  // getBindingsForWorkspace is NOT safe for this before/after comparison: it
  // SYNTHESIZES a phantom binding whenever `workspace.bindings` is empty/absent
  // (by design, for legacy un-migrated workspaces), so a real removal that
  // empties `workspace.bindings` to `[]` would read back as an unchanged
  // count. The reliable signal is reference identity on the RAW
  // `workspace.bindings` array: unlinkProvider only ever reassigns it (always
  // to a new array, via `.filter()`) on an actual removal, and leaves it
  // byte-identical (same reference, including both undefined) on a no-op.
  const bindingsBefore = workspace.bindings;
  unlinkProvider(workspace, provider, scope);
  const bindingRemoved = workspace.bindings !== bindingsBefore;

  // LIN-1523: unlinking a binding revokes its durable credential too — the
  // existing session-side delete (inside unlinkProvider, untouched,
  // unlinkProvider stays a pure/sync mutator) stays; this is ADDITIVE alongside
  // it, not a replacement. Gated on `bindingRemoved` (LIN-1524 close-out
  // Finding #2): a POST with a non-matching `scope` must not destroy a durable
  // record whose session binding is still intact.
  //
  // LIN-1887 N2 REPEALS the `provider === 'linear'` gate that used to guard this
  // line. Its rationale — "the durable store is Linear-only by design, so
  // unlinking a non-Linear provider must not touch it" — was true only while one
  // refreshable provider per workspace was true. Jira is the second, and its
  // credential is as revocable as Linear's. The gate does not disappear; it
  // becomes the PARTITION argument, which is strictly more precise: unlinking
  // Jira now deletes exactly Jira's credential and provably cannot reach
  // Linear's. Unlinking a provider that never had a durable record (github
  // family) is a harmless no-op on a missing `_id`, the same no-op the old gate
  // achieved by not running.
  if (bindingRemoved) {
    await ownerCredentialStore.delete(req.session.accountId, workspace.urlKey, provider);
    // LIN-3619: unlinking the LAST binding leaves nothing for the tokens and
    // /t/ links to reach, so they are revoked; a partial unlink keeps them.
    // Decided on the post-unlink raw `workspace.bindings`, not
    // getBindingsForWorkspace, which synthesizes a binding when the array is empty.
    if (workspace.bindings.length === 0) {
      await workspaceRemovalRevoker.revoke({ urlKey: workspace.urlKey, workspaceId: workspace.id, accountId: req.session.accountId })
    }
    // LIN-3124 PR2 (D4, last-referent unlink): release the connection-backed
    // credential only when this binding was the last referent. Inert for legacy.
    // B1: `unlinkProvider` above has ALREADY reassigned `workspace.bindings`
    // without the removed binding, so the release must see the PRE-unlink array
    // (`bindingsBefore`) or it filters to nothing and never fires.
    await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace: { urlKey: workspace.urlKey, bindings: bindingsBefore }, provider, scope, mode: 'unlink', evict: evictReferentFor(req.session.accountId) })
  }

  try {
    await saveSession(req.session);
  } catch (err) {
    console.error('Failed to persist provider removal:', err);
    return res.status(500).send(renderErrorPage('Settings Error', 'Failed to remove provider. Please try again.', {
      action: 'Back to settings',
      actionUrl: settingsUrl
    }));
  }

  res.redirect(`${settingsUrl}?provider_removed=${encodeURIComponent(provider)}`);
});

/**
 * Switch the active provider of the viewed workspace to an existing binding
 * (LIN-717). The coexistence fix: bindings already survive an add-source, but
 * nothing could re-point the single active provider the views render. Mirrors the
 * /providers/remove POST→redirect pattern; setActiveProvider moves the active
 * pointer + scalar credential mirror atomically, no-op on an unknown binding.
 */
app.post('/workspace/:urlKey/settings/providers/switch', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const settingsUrl = settingsAreaUrl(workspace.urlKey, 'sources');
  const { provider, scope } = req.body;

  if (!provider || !scope) {
    return res.redirect(`${settingsUrl}?provider_error=invalid`);
  }

  setActiveProvider(workspace, provider, scope);

  try {
    await saveSession(req.session);
  } catch (err) {
    console.error('Failed to persist provider switch:', err);
    return res.status(500).send(renderErrorPage('Settings Error', 'Failed to switch provider. Please try again.', {
      action: 'Back to settings',
      actionUrl: settingsUrl
    }));
  }

  res.redirect(`${settingsUrl}?provider_switched=${encodeURIComponent(provider)}`);
});

/**
 * Refresh / test a provider binding's auth. Validates the EXISTING credential via
 * a lightweight provider read (fetchViewer, falling back to fetchOrganization) —
 * it invents no new auth mechanism. Reports ok/fail back through the redirect.
 */
app.post('/workspace/:urlKey/settings/providers/refresh', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const settingsUrl = settingsAreaUrl(workspace.urlKey, 'sources');
  const { provider, scope } = req.body;

  if (!provider || !scope) {
    return res.redirect(`${settingsUrl}?provider_error=invalid`);
  }

  const token = getWorkspaceToken(workspace, provider, scope);
  const providerInstance = getProvider(provider);
  // Validate the EXISTING credential via the first lightweight read the provider
  // actually implements — Linear has fetchViewer, the local provider exposes
  // fetchProjectsList. We invent no new auth mechanism; a successful read means
  // the binding's token authenticates.
  const READ_PROBES = ['fetchViewer', 'fetchOrganization', 'fetchProjectsList'];
  let ok = false;
  if (providerInstance && token) {
    const probe = READ_PROBES.find(m => providerInstance.supports(m));
    if (probe) {
      try {
        await providerInstance[probe](token);
        ok = true;
      } catch (err) {
        ok = false;
      }
    }
  }

  res.redirect(`${settingsUrl}?provider_${ok ? 'ok' : 'fail'}=${encodeURIComponent(provider)}`);
});

/**
 * Add a provider source. Routes an OAuth provider into its auth-begin flow. The
 * GitHub add-source path (LIN-541) carries `mode=add-source` so its callback
 * links the new binding onto THIS workspace rather than creating a new one.
 */
app.post('/workspace/:urlKey/settings/providers/add', workspaceFromUrl, async (req, res) => {
  const workspace = req.workspace;
  const settingsUrl = settingsAreaUrl(workspace.urlKey, 'sources');
  const { provider } = req.body;

  // LIN-3334: a workspace may have only one source of each kind. Refuse a
  // second github / jira source with a plain message BEFORE
  // any OAuth/install redirect. The `linear` arm is deliberately EXEMPT: a
  // second Linear org is its OWN workspace (LIN-1351), so "connect another
  // Linear org" must keep working (it is not an add-onto-this-workspace).
  if (provider === 'github' || provider === 'jira') {
    const conflict = sameKindSourceBound(workspace, provider);
    if (conflict) {
      const providerLabel = getProvider(provider)?.ui?.displayName || provider;
      return res.status(409).send(renderErrorPage(
        'One source per kind',
        oneSourcePerKindMessage(providerLabel, conflict.scope),
        { action: 'Back to settings', actionUrl: settingsUrl }
      ));
    }
  }

  // LIN-4682: every start below is POST only, so each hand-off is a 307, which the browser follows with a POST to the
  // start (a 302 would turn it into a GET and land on the Continue page instead).
  //
  // GitHub OAuth begin in add-source mode. Carry the VIEWED workspace's urlKey
  // (this :urlKey route context) so the callback binds onto THIS workspace, not
  // the session's active one — a multi-workspace user viewing A while B is active
  // must bind onto A (LIN-541).
  if (provider === 'github') {
    return res.redirect(307, withHeldMarker(`/auth/github?mode=add-source&workspace=${encodeURIComponent(workspace.urlKey)}`, getProvider('github')));
  }

  // Linear add-source (LIN-1351): connect an ADDITIONAL Linear org for the
  // signed-in user. Unlike GitHub (which binds a source onto THIS workspace), a
  // 2nd Linear org IS its own workspace — its callback links the org's org-scoped
  // identity onto the CURRENT account without regenerating. Carry the VIEWED
  // workspace's urlKey so the post-link redirect returns to its settings page.
  if (provider === 'linear') {
    return res.redirect(307, `/auth/linear?mode=add-source&workspace=${encodeURIComponent(workspace.urlKey)}`);
  }

  // Jira add-source. Two auth shapes now exist, so this fork is a real product
  // choice (D5, John's): an EXPLICIT choice between them, rather than making
  // OAuth the default for new links. That is the only option that does not
  // change the behaviour of an add path validated in production on 2026-08-07,
  // and it keeps the Basic form reachable on a server with no Atlassian app
  // configured — which is also why `lib/render-settings.js`'s Jira row stays
  // unconditionally enabled and the config gate applies to the OAuth OPTION
  // rather than the row.
  //
  // `authType` rides as an explicit form value from the chooser. Absent (or
  // anything else) means Basic — the Phase 1 default, byte-identical to before,
  // including the `?workspace=` query-param convention: the Basic route has no
  // redirect round-trip, so it needs no session-carried intent. The OAuth route
  // does, and mints its own.
  if (provider === 'jira') {
    if (req.body?.authType === 'oauth') {
      if (!isJiraOAuthConfigured()) {
        return res.redirect(`${settingsUrl}?provider_error=jira-oauth-not-configured`);
      }
      // `mode=add-source` is now EXPLICIT (LIN-1890 E1). The route used to
      // hard-code add-source and this link relied on that; the landing entry
      // made `new` the default, so an add-source caller must say so or it would
      // silently mint a second workspace instead of binding onto this one.
      // Mirrors the GitHub add-source link above, verbatim.
      return res.redirect(307, `/auth/jira/oauth?mode=add-source&workspace=${encodeURIComponent(workspace.urlKey)}`);
    }
    return res.redirect(`/auth/jira?workspace=${encodeURIComponent(workspace.urlKey)}`);
  }

  return res.redirect(`${settingsUrl}?provider_error=unsupported-add`);
});

// =============================================================================
// Legacy Route Redirects
// =============================================================================
app.use(createLegacyRedirects())

// =============================================================================
// Global Error Handler (LIN-608)
// =============================================================================
// Final 4-arg Express error-handling middleware. Any error passed to next(err) —
// including a rejected promise from an async handler wrapped with `.catch(next)`
// (see routes/dashboard.js) — lands here and surfaces as a visible 500 instead of
// crashing the process or silently hanging the request. Must be registered last,
// after every route.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err)
  const wantsJson = req.path.includes('/api/') ||
    req.xhr ||
    (req.headers.accept || '').includes('application/json')

  // Honor a client error (4xx) the error already carries — most importantly a
  // malformed / oversized request body, which body-parser throws with
  // `type: 'entity.parse.failed'` / `status: 400` (or `entity.too.large` / 413)
  // BEFORE any route handler runs, so it can only be caught here (LIN-1158).
  // Surfacing it as 500 misleads callers into thinking the server/provider is
  // broken and floods the logs with bogus "Unhandled route error" stacks.
  const clientStatus = clientErrorStatus(err)
  if (clientStatus !== null) {
    // Quiet, single-line log — this is bad input, not a server fault.
    console.warn('Client request error:', req.method, req.originalUrl, '-', clientStatus, err?.type || err?.message)
    const message = clientErrorMessage(clientStatus, err)
    if (wantsJson) {
      jsonError(res, clientStatus, message)
    } else {
      res.status(clientStatus).send(renderErrorPage(message, message, { action: 'Go back', actionUrl: req.originalUrl || '/' }))
    }
    return
  }

  // Genuinely unexpected error → full stack + 500 (unchanged path).
  console.error('Unhandled route error:', req.method, req.originalUrl, '-', err?.stack || err)
  if (wantsJson) {
    serverError.json(res, 'Internal server error')
  } else {
    // Helpful themed fallback page instead of a raw host crash / plain text (LIN-609).
    res.status(500).send(renderErrorPage(
      'Something went wrong',
      'An unexpected error occurred while handling your request. This has been logged. Please try again.',
      { action: 'Try again', actionUrl: req.originalUrl || '/' }
    ))
  }
})

// =============================================================================
// Server Startup
// =============================================================================
const PORT = process.env.PORT || 3000
// Handles captured for graceful shutdown (LIN-1691) — both were previously
// discarded, leaving nothing for a SIGTERM handler to close.
let cleanupTimer
// Handle for the one-shot post-listen deferred-index build (LIN-3865), so
// gracefulShutdown can cancel it.
let deferredIndexBuild
// Handle for the post-listen step backfills (LIN-4620), cancelled in gracefulShutdown.
let stepBackfills
// LIN-4613: under HARBOUR_SIGN_IN=local the server listens on 127.0.0.1 only (lib/local-sign-in.js listenHost), so
// no other machine reaches the owner's automatic sign-in; otherwise every interface, as before. The line names the
// port actually bound, so PORT=0 (any free port, bin/harbour.js --port 0) prints a usable address, and the
// 'harbour:listening' event hands that address to an in-process starter (bin/harbour.js) without a second listen.
const server = app.listen(PORT, listenHost(process.env), () => {
  console.log(`Harbour running at http://localhost:${server.address().port}`)
  process.emit('harbour:listening', server.address())

  // Arm the scheduler's timers here, not in the top-level boot block: /health
  // can't be reached and a deploy healthcheck can't pass until app.listen has
  // actually opened, so starting earlier would let a tick begin acquiring and
  // running before the process is reachable at all (LIN-2128, plan-review F4).
  scheduler.start()

  // Report which deferred indexes exist (LIN-3811). Report only: this call
  // builds nothing, and it is not awaited, so it can never delay the listen it
  // follows.
  reportDeferredIndexes(db).catch((err) => {
    console.error(`[db-indexes] deferred-index report failed — state unknown this boot: ${err.message}`)
  })

  // Build any still-pending deferred index, once, after a short delay (LIN-3865;
  // supersedes LIN-3811's script-only rule). Not awaited, never throws, and the
  // delay keeps it clear of a deploy handover. Cancelled in gracefulShutdown.
  deferredIndexBuild = scheduleDeferredIndexBuild(db)

  // The deploy-time step backfills (LIN-4620, lib/step-state.js): stored wakes get their step id, then every row stored
  // under an older STEP_RULE_VERSION is re-derived. Once per boot, after a short delay, like the deferred index build
  // above: a full re-derivation must never hold the listen. Not awaited, never throws, idempotent and resumable; one
  // `[wake-step-backfill]` and one `[step-rule-backfill]` summary line. Until it has run, the read-time self-heal
  // re-derives any row it has not reached (such a row is never fresh).
  stepBackfills = scheduleStepBackfills({ queue: dispatchQueueCollection, history: dispatchHistoryCollection })

  // Start periodic cleanup of expired items (every hour)
  const CLEANUP_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
  const runHourlyCleanup = createHourlyCleanupRun({
    dispatchQueueStore,
    freeTierStore,
    proxyTokenStore,
    observationSessionsStore,
    harbourFeedbackTokenStore,
    observerStateStore,
    observerShadowLogStore,
    sessionStore,
    consumerHeartbeatStore,
    recordsStore,
    // LIN-4686: the abandoned local-only account sweep, a bounded batch per tick (lib/abandoned-local-accounts.js).
    sweepAbandonedLocalAccounts: () => sweepAbandonedLocalAccounts({ db }),
    // LIN-4687: rate-limit hits past their window (no TTL index, lib/db-indexes.js).
    sweepRateLimitHits: () => sweepRateLimitHits({ collection: rateLimitHitsCollection }),
    sweepTraceRetention: () => sweepTraceRetention({ workspacePreferencesStore, promptTraceStore })
  })
  cleanupTimer = setInterval(runHourlyCleanup, CLEANUP_INTERVAL_MS)
})

// Graceful shutdown (LIN-1691). Previously there was no SIGTERM/SIGINT
// handling at all, so a deploy's draining window bought nothing — the
// process was killed immediately, cutting off in-flight requests.
//
// The app deliberately holds some requests open far longer than a short
// drain window: the dispatch long-poll caps at DISPATCH_WAIT_MAX_S (~50s,
// routes/proxy.js) and SSE/keepalive streams (lib/http-keepalive.js) run
// for the length of an AI call. server.close() waits for in-flight
// connections to finish, so a hung stream could wedge shutdown — the
// unref'd force-exit backstop below is the real safety valve for that case.
// (Deployment-side draining/healthcheck config is a deferred follow-up —
// see the LIN-1691 close-out ledger — but this backstop protects local/CI
// shutdown regardless of what the host is configured with.)
const FORCE_EXIT_TIMEOUT_MS = 65_000

function gracefulShutdown(signal) {
  console.log(`${signal} received, shutting down gracefully`)

  // Timer teardown moves ahead of the drain (LIN-2128, plan §7). Clearing
  // these inside server.close()'s callback — as cleanupTimer alone used to —
  // only fires once the drain completes, up to FORCE_EXIT_TIMEOUT_MS below,
  // because the app deliberately holds some connections open that long (see
  // the comment above). scheduler.stop() living there would keep it ticking
  // through exactly the deploy-rollover overlap window this ticket exists to
  // close, so both it and cleanupTimer's teardown run synchronously here,
  // before server.close() — cleanupTimer is a genuine beneficiary of the
  // same fix, not a bystander paying an unrelated cost, since its own hourly
  // cleanup work currently races dbClient.close() in that same callback.
  // Neither `clearInterval` nor `scheduler.stop()` can cut off work already
  // in flight — only future fires — so a tick or cleanup cycle mid-run at
  // shutdown time still completes on its own.
  scheduler.stop()
  if (cleanupTimer) clearInterval(cleanupTimer)
  // The drain can outlast the build delay, so unref alone would still let the
  // deferred-index build start mid-drain (LIN-3865). Stops an unstarted build only.
  deferredIndexBuild?.cancel()
  stepBackfills?.cancel()

  // Idle keep-alive sockets would otherwise hold server.close() open until
  // keepAliveTimeout; only supported on Node >= 18.2, so optionally chained.
  server.closeIdleConnections?.()

  server.close(async () => {
    try {
      await dbClient.close()
    } catch (err) {
      console.error('Error closing DB client during shutdown:', err)
    }
    process.exit(0)
  })

  const forceExit = setTimeout(() => {
    console.error(`Shutdown did not complete within ${FORCE_EXIT_TIMEOUT_MS}ms, forcing exit`)
    process.exit(1)
  }, FORCE_EXIT_TIMEOUT_MS)
  forceExit.unref()
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))
