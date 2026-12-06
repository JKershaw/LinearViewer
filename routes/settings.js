// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Settings, one page per area (LIN-3846), moved out of server.js the way
 * routes/settings-model.js was (LIN-3853), following LIN-3742's flat routes and
 * LIN-3755's rule that a renderer takes the workspace it is given.
 *
 *   GET  /workspace/:urlKey/settings                         the index (the list of areas)
 *   GET  /workspace/:urlKey/settings/:area                   one area (lib/settings-areas.js)
 *   POST /workspace/:urlKey/settings/workspace-features      periodic reviews and agents-can-change-models; asks why, logs, Undo
 *   POST /workspace/:urlKey/settings/running/halt            pause / stop / resume; OWNER-ONLY
 *   POST /workspace/:urlKey/settings/health/trace-retention  how long prompt traces are kept; OWNER-ONLY (LIN-4638)
 *   POST /workspace/:urlKey/settings/change-log/:source/:id/undo
 *
 * Halt is a request the runner honours, so both halt writers here
 * (`running/halt` and the undo of a `halt` entry) call
 * `resolveRunnerOwnerRefusal` before the first store write (LIN-3398/3408),
 * and the LIN-3383 census (tests/unit/lin-3383-runner-enqueue-census.test.js)
 * pins that. Any member may still change periodic reviews (John, 24 Oct: "happy
 * with any member being able to change the settings").
 *
 * The other settings POSTs (features, theme, providers, proxy-default, the
 * model forms, OpenRouter) stay where they were; only their redirect target
 * moved to the area that holds them.
 */
import { Router } from 'express';
import { renderSettingsPage } from '../lib/render-settings.js';
import { renderErrorPage } from '../lib/render.js';
import { AREAS, getArea, settingsAreaUrl, STATE_MAX_LENGTH } from '../lib/settings-areas.js';
import { FEATURE_DEFAULTS, isValidWorkspaceFeatureKey } from '../lib/feature-defaults.js';
import { buildKeyList, copyLineageQuery, isHandAgentKey } from '../lib/settings-keys.js';
import { takingWorkOf, canTakeWork as canTakeWorkOf } from '../lib/taking-work.js';
import { readOwnerSeamStatus } from '../lib/workspace-owner.js';
import { resolveRunnerOwnerRefusal, sendRunnerRefusal } from '../lib/runner-owner-gate.js';
import { mergeChangeLog, ChangeLogError, UNKNOWN_VALUE } from '../lib/workspace-change-log.js';
import { DEFAULT_MODEL, getModelDisplayName, resolveFreeTierModel } from '../lib/openrouter.js';
import { AGENT_JOB_IDS, HARBOUR_JOB_IDS, effectiveTable, resolveAgentFromTable, prefillDefaults } from '../lib/model-routing.js';
import { agentSpendByJob, harbourSpendByJob, typicalByModel, spendByEffectiveModel } from '../lib/model-routing-spend.js';
import { callsSurfaceOf } from '../lib/cost-read-calls.js';
import { summariseRouting, summariseSpend } from '../lib/model-routing-summary.js';
import { runnableGuard } from '../lib/model-routing-edit.js';
import { readModelsHistory } from '../lib/model-routing-history.js';
import { HALT_MODES, HALT_MODE_ERROR } from '../lib/workspace-halt.js';
import { CREDENTIAL_DEAD_VERDICT } from '../lib/credential-state.js';
import { badRequest, serverError } from '../lib/errors.js';
import { resolveOwnerMintRefusal, sendOwnerRefusal } from '../lib/owner-mint-refusals.js';
import { readTraceRetentionDays, parseTraceRetentionChoice } from '../lib/prompt-trace-retention.js';
import { workspaceLabel } from '../lib/workspace-lookup.js';

/**
 * Provider-action notice from the redirect's query (LIN-634/LIN-2803).
 *
 * Moved verbatim from server.js. The `activate` affordance only ever ADDS to a
 * notice, and only when the one-shot post-bind flash's own provider matches
 * THIS notice's `provider_ok` (a stale or cross-tab flash must not attach to an
 * unrelated notice) and that provider's add genuinely binds onto this workspace
 * rather than creating a separate one (`createsWorkspace !== true`: Linear's add
 * still writes a flash but never earns `activate`).
 *
 * LIN-4705: that same just-added case says which act it was, "Added GitHub Issues to Acme.", so the person can tell
 * adding a tracker to this workspace from making a new one (which lands in the new workspace, named in the rail, and
 * shows no notice here). Any other `provider_ok` (a reload, a Test connection) keeps the old words.
 * @param {Object} query - req.query
 * @param {{provider: string, scope: string}|null} [flash] - the just-read-and-cleared session flash
 * @param {(name: string) => any} getProvider
 * @param {string|null} [workspaceName] - the workspace the source was added to
 * @returns {{type: 'ok'|'fail'|'blocked', text: string, activate?: {provider: string, scope: string}}|null}
 */
export function providerNoticeFromQuery(query = {}, flash = null, getProvider = () => null, workspaceName = null) {
  if (query.provider_blocked) {
    return { type: 'blocked', text: `Adding ${query.provider_blocked} is not available yet.` };
  }
  if (query.provider_removed) {
    return { type: 'ok', text: `Removed ${query.provider_removed} binding.` };
  }
  if (query.provider_switched) {
    return { type: 'ok', text: `Switched active provider to ${query.provider_switched}.` };
  }
  if (query.provider_ok) {
    const notice = { type: 'ok', text: `${query.provider_ok} credentials are valid.` };
    if (flash && flash.provider === query.provider_ok && getProvider(flash.provider)?.addProvider?.createsWorkspace !== true) {
      notice.activate = { provider: flash.provider, scope: flash.scope };
      const label = getProvider(flash.provider)?.ui?.displayName || flash.provider;
      notice.text = `Added ${label} to ${workspaceName || 'this workspace'}.`;
    }
    return notice;
  }
  if (query.provider_fail) {
    return { type: 'fail', text: `${query.provider_fail} credentials failed validation.` };
  }
  if (query.provider_error) {
    return { type: 'fail', text: 'Provider action could not be completed.' };
  }
  return null;
}

const PROVIDER_QUERY_KEYS = ['provider_ok', 'provider_fail', 'provider_error', 'provider_removed', 'provider_switched', 'provider_blocked'];

/** Short messages for the `?error=` codes the change-log redirects carry (never a reflected string). */
const CHANGE_ERRORS = {
  invalid: 'That change could not be made: a model would not run on its harness. Nothing was changed.',
  reason: 'A reason is needed (up to 500 characters).',
  conflict: 'That setting has changed since, so undo would overwrite it. Nothing was changed.',
  not_found: 'That change is not in the log.',
  not_undoable: 'That change cannot be undone.',
  already_undone: 'That change was already undone.',
  log_failed: 'The change was saved but its log entry was not. Check the Change log.',
  retention_invalid: 'That is not one of the choices for keeping prompt traces. Nothing was changed.'
};

/**
 * The message for a `?error=` code, or null for a code CHANGE_ERRORS does not hold. An own-property
 * read: a code naming an Object.prototype member (`constructor`, `__proto__`, `toString`) is unknown
 * like any other, never the inherited member (LIN-3589). Every `?error=` read goes through here.
 */
function changeErrorText(code) {
  return typeof code === 'string' && Object.hasOwn(CHANGE_ERRORS, code) ? CHANGE_ERRORS[code] : null;
}

const DEFAULT_REASON_LIMIT = 500;

/**
 * The workspace feature switches that are changes for everyone, with the area each lives in.
 * A new workspace feature key must be added here (and to the change log's SETTINGS) before the
 * route accepts it: it would otherwise change for everyone with no reason and no log entry.
 */
const LOGGED_WORKSPACE_FEATURES = { periodicals: 'running', modelRoutingProxyWrites: 'agent-access' };

function cookieTheme(req) {
  if (req.session?.theme === 'dark' || req.session?.theme === 'light') return req.session.theme;
  const m = /(?:^|;\s*)theme=(dark|light)/.exec(req.headers?.cookie || '');
  return m ? m[1] : 'light';
}

/** A read the page can do without: its failure is logged and the page shows what it has (LIN-3855). */
async function safeRead(read, fallback) {
  try {
    return await read();
  } catch (err) {
    console.error('Settings › Models read error:', err.message);
    return fallback;
  }
}

export function createSettingsRouter(deps) {
  const {
    workspaceFromUrl, getOpenRouterSource, getDeployInfo, userPreferencesStore, workspacePreferencesStore,
    llmCallLogStore, promptTraceStore, accountStore, requestFeatureFlags,
    getWorkspaceFeatures, setWorkspaceFeature, getModelCatalog, shouldMockAi, suggestedModels,
    getProvider, getProviderForWorkspace, getBindingsForWorkspace, getBindingCredentials, isActiveBinding,
    dispatchPresetsStore, proxyTokenStore, dispatchTokenStore, proxyEventStore, workspaceHaltStore,
    workspaceChangeLogStore, modelRoutingStore, workspaceOwnerCheck, dispatchStore, requestUsageLoader
  } = deps;
  const router = Router();

  const ownerOf = async (req) => {
    const accountId = req.session?.accountId;
    if (!accountId || !workspaceOwnerCheck) return false;
    const { status } = await readOwnerSeamStatus(() => workspaceOwnerCheck({ workspaceId: req.workspace.id, accountId }));
    return status === 'owner';
  };

  const actorOf = (req) => ({ via: 'page', ...(req.session?.accountId ? { id: req.session.accountId } : {}) });
  const reasonOf = (req) => (typeof req.body?.reason === 'string' ? req.body.reason.trim() : '');
  const reasonOk = (reason) => reason.length > 0 && reason.length <= DEFAULT_REASON_LIMIT;
  const backTo = (workspace, areaId, query) => settingsAreaUrl(workspace.urlKey, areaId, query);
  const wantsJson = (req) => req.headers['x-requested-with'] === 'XMLHttpRequest';

  // The owner gate for every session-side halt write (LIN-3398/3408). One call shape:
  // the refusal envelope, or null when the viewer owns the workspace. It uses the ONE
  // hoisted owner seam (`workspaceOwnerCheck`, server.js); fail-closed when it is absent.
  const haltRefusal = (req) => resolveRunnerOwnerRefusal({
    ownerCheck: workspaceOwnerCheck,
    workspaceId: req.workspace.id,
    accountId: req.session?.accountId
  });

  /**
   * The ONLY place this router touches the halt store, so the LIN-3383 census
   * (tests/unit/lin-3383-runner-enqueue-census.test.js) pins one gated site per sink.
   * It gates itself first and returns the refusal (or null once written): callers
   * also gate earlier where the order matters (a member must be refused before a
   * reason or a conflict is looked at), and that earlier call is not what the census
   * trusts. `value` is 'none' (resume), 'pause' or 'stop'.
   */
  async function writeHalt(req, value, { reason, quiet = false } = {}) {
    const refusal = await haltRefusal(req);
    if (refusal) return refusal;
    const urlKey = req.workspace.urlKey;
    const setBy = req.session?.accountId || null;
    // `quiet` (Undo): the change log writes its own single `undo` row, so the halt
    // store's hook must not add a "Changed outside Settings" one.
    if (value === 'none') {
      await workspaceHaltStore.clearWorkspaceHalt(urlKey, { via: 'page', setBy, reason, quiet });
    } else {
      await workspaceHaltStore.setWorkspaceHalt(urlKey, { mode: value, setBy, now: new Date(), via: 'page', reason, quiet });
    }
    return null;
  }

  async function readHaltMode(urlKey) {
    if (!workspaceHaltStore) return 'none';
    try {
      const doc = await workspaceHaltStore.getWorkspaceHalt(urlKey);
      return doc?.mode || 'none';
    } catch {
      return UNKNOWN_VALUE;
    }
  }

  // LIN-4638: how long this workspace keeps its prompt traces, null for forever. A failed read
  // answers {} (getWorkspacePreferences), which is forever: the fail-safe toward keeping.
  async function readTraceRetention(urlKey) {
    if (!workspacePreferencesStore) return null;
    const prefs = await workspacePreferencesStore.getWorkspacePreferences(urlKey);
    return readTraceRetentionDays(prefs?.traceRetentionDays);
  }

  // The owner gate for both trace-retention writers (the save and the undo of its log entry).
  // A shorter time deletes traces, so only the owner may set it, through the ONE hoisted seam;
  // fail-closed when it is absent.
  const traceRetentionRefusal = (req) => resolveOwnerMintRefusal({
    ownerCheck: workspaceOwnerCheck,
    workspaceId: req.workspace.id,
    accountId: req.session?.accountId,
    ownerOnlyCode: 'TRACE_RETENTION_OWNER_ONLY'
  });

  /** The only place this router writes trace retention. Gates itself first; returns the refusal, or null once written. */
  async function writeTraceRetention(req, days) {
    const refusal = await traceRetentionRefusal(req);
    if (refusal) return refusal;
    await workspacePreferencesStore.setTraceRetentionDays(req.workspace.urlKey, days);
    return null;
  }

  async function readChangeRows(urlKey) {
    const [workspaceRows, modelRows] = await Promise.all([
      workspaceChangeLogStore ? workspaceChangeLogStore.getLog(urlKey, { limit: 50 }).catch(() => []) : [],
      modelRoutingStore ? modelRoutingStore.getLog(urlKey, { limit: 50 }).catch(() => []) : []
    ]);
    return mergeChangeLog(workspaceRows, modelRows);
  }

  /**
   * Render one area (or the index when `areaId` is null). Reads only what the
   * sidebar's state words and the shown area need.
   */
  async function sendSettingsPage(req, res, areaId) {
    const workspace = req.workspace;
    const bodyAreaId = areaId || AREAS[0].id;

    // One-shot session flash (LIN-2803): read and delete unconditionally, on
    // EVERY settings load (index and each area), even when this load carries no
    // matching `provider_ok` — a stale flash must never survive a second,
    // unrelated settings load. `resave: false` still persists the deletion.
    const providerAddedFlash = req.session.providerAdded || null;
    delete req.session.providerAdded;
    const providerNotice = providerNoticeFromQuery(req.query, providerAddedFlash, getProvider, workspaceLabel(workspace));

    // Determine OpenRouter connection status
    const openRouterSource = getOpenRouterSource(req);
    const deployInfo = getDeployInfo();

    // Durable unattended-use consent state (LIN-2412) — a FRESH read of the
    // current account's own durable preferences, never from req.session (the
    // interactive chain never reads this field, and this route must not start
    // mirroring it into the session either).
    const openRouterConsentedAt = req.session.accountId
      ? await userPreferencesStore.getOpenRouterConsent(req.session.accountId)
      : null;

    // LIN-3855: the Models summary reads the effective table (what jobs run on), not the job-less default
    // that no running call reads. One read for every area. Off Models it is spend-free (LIN-3952): one model
    // in use, or a count. Models replaces it with the model carrying the most priced spend, once its spend is read.
    const table = await modelRoutingStore.getTable(workspace.urlKey);
    const effective = effectiveTable(table, { defaultModel: DEFAULT_MODEL });
    const modelsSummary = summariseRouting(effective.jobs, getModelDisplayName, { width: STATE_MAX_LENGTH });
    const workspaceFeatures = await getWorkspaceFeatures({ urlKey: workspace.urlKey, store: workspacePreferencesStore });
    const featureFlags = await requestFeatureFlags(req);

    // Provider bindings (LIN-634): shape each with its provider's display name;
    // mark the binding matching the workspace's active pointer AND whose
    // credential is the one mirrored into the scalar fields.
    const providerBindings = getBindingsForWorkspace(workspace).map(b => ({
      provider: b.provider,
      scope: b.scope,
      displayName: getProvider(b.provider)?.ui?.displayName || b.provider,
      token: getBindingCredentials(b)?.token,
      active: isActiveBinding(workspace, b),
    }));

    // Keys, each way of taking work and the halt, for Running / Taking work / Agent access / Health.
    const [proxyRows, dispatchRows, haltMode, isOwner, changeRows, credentialHealth] = await Promise.all([
      // LIN-4690: the viewer, so a copy's pick-up address reaches only its creator.
      proxyTokenStore.listTokens(workspace.urlKey, { viewerAccountId: req.session?.accountId || null }),
      dispatchTokenStore.listTokens(workspace.urlKey),
      readHaltMode(workspace.urlKey),
      ownerOf(req),
      readChangeRows(workspace.urlKey),
      proxyEventStore ? proxyEventStore.listCredentialHealth(workspace.urlKey) : { tokens: [] }
    ]);
    // LIN-4698: Simple Dispatcher and the Claude Code runner as two facts, read once. `canTakeWork` is the
    // either-one rule (the same one run controls use), for the halt controls and Models.
    const takingWork = takingWorkOf({ proxyRows, dispatchRows });
    const canTakeWork = canTakeWorkOf(takingWork);
    // LIN-4690: which copies were tried again (a refused exchange naming them), read
    // only when the workspace has a copy lineage, bounded by the oldest one's mint.
    const lineages = copyLineageQuery(proxyRows);
    const triedAgainIds = proxyEventStore && lineages.ids.length
      ? await proxyEventStore.listTriedAgainCopyIds(workspace.urlKey, lineages)
      : [];
    const keys = buildKeyList({ proxyRows, dispatchRows, isOwner, urlKey: workspace.urlKey, triedAgainIds });
    const problems = (credentialHealth?.tokens || []).filter(t => t.verdict === CREDENTIAL_DEAD_VERDICT);
    const proxyDefault = req.session.proxyDefault !== false;

    const states = {};
    const stateCtx = {
      providerBindings,
      modelsSummary,
      haltMode, takingWork,
      // Live agent keys a person made by hand only (LIN-3890's ruling): copies and run keys are their own groups,
      // read from who made each key (LIN-4699, `madeBy`), and Simple Dispatcher and Claude Code runner keys are
      // counted under Taking work (LIN-4698). The same predicate the first Agent access group renders.
      keyCount: keys.filter(isHandAgentKey).length,
      healthProblems: problems.length,
      changeLogCount: changeRows.length,
      featuresOn: Object.keys(FEATURE_DEFAULTS).filter(k => featureFlags[k] ?? FEATURE_DEFAULTS[k]).length + (proxyDefault ? 1 : 0),
      openRouterSource
    };
    for (const a of AREAS) states[a.id] = a.state(stateCtx);

    // Heavy reads only for the page that shows them.
    let llmStats = null;
    let providerContextSummary = null;
    let traceRetentionDays = null;
    if (bodyAreaId === 'health') {
      traceRetentionDays = await readTraceRetention(workspace.urlKey);
      // Settings › Health's calls: the window's docs, summed by the one calls read (LIN-4179); a null cost stays unpriced.
      llmStats = callsSurfaceOf(llmCallLogStore?.listInHorizon ? await llmCallLogStore.listInHorizon(workspace.urlKey) : []);
      // Provider-context disclosure (LIN-2357): a null providerUi on a recorded
      // prompt trace as counts + a coverage basis.
      providerContextSummary = await promptTraceStore.summarizeProviderContext(
        workspace.urlKey,
        { expectedUi: getProviderForWorkspace(workspace)?.ui || null }
      );
    }

    let dispatchDefaults = {};
    let dispatchPresets = [];
    let dispatchModelCatalog = [];
    let modelsData = null;
    if (bodyAreaId === 'models') {
      // The Models page reads the effective table (above) and its spend: the dispatch history and the call log,
      // one read each for the 30-day window. A read that fails shows an empty spend, never a page error.
      const [history, callDocs, log, presets] = await Promise.all([
        safeRead(() => readModelsHistory(dispatchStore, workspace.urlKey, requestUsageLoader), { items: [], total: 0, workerSessions: [] }),
        safeRead(() => (llmCallLogStore?.listInHorizon ? llmCallLogStore.listInHorizon(workspace.urlKey) : []), []),
        modelRoutingStore.getLog(workspace.urlKey, { limit: 50 }),
        modelRoutingStore.listPresets(workspace.urlKey)
      ]);
      // Live OpenRouter catalog, mocked by the same predicate as the AI mock so
      // automated runs never make a live network call.
      dispatchModelCatalog = await getModelCatalog({ mock: shouldMockAi(workspace) });
      // LIN-3952: on Models the sidebar names the model that carries the most priced spend (each job's spend, credited to
      // its effective model), so it is set here, after the spend is read.
      states.models = getArea('models').state({
        ...stateCtx,
        modelsSummary: summariseSpend(spendByEffectiveModel([...agentSpendByJob(history.workerSessions, { jobs: AGENT_JOB_IDS }), ...harbourSpendByJob(callDocs, { jobs: HARBOUR_JOB_IDS })], effective.jobs), getModelDisplayName, { width: STATE_MAX_LENGTH })
      });
      try {
        dispatchPresets = dispatchPresetsStore ? await dispatchPresetsStore.list(workspace.urlKey) : [];
      } catch (e) {
        // Non-fatal: the section renders empty.
      }
      const flash = req.session?.modelsFlash || null;
      if (req.session) delete req.session.modelsFlash;
      const errorText = changeErrorText(req.query.error);
      modelsData = {
        urlKey: workspace.urlKey,
        viewerAccountId: req.session?.accountId || null,
        canTakeWork,
        // On the free tier every Harbour call runs this model whatever is stored (LIN-3952 item 6).
        freeTierModel: openRouterSource === 'free' ? resolveFreeTierModel() : null,
        table,
        effective,
        agentSpend: agentSpendByJob(history.workerSessions, { jobs: AGENT_JOB_IDS }),
        // LIN-3962: each agent job's typical cost per model, for the decision panel's suggested models.
        agentTypicals: Object.fromEntries(AGENT_JOB_IDS.map((id) => [id, typicalByModel(history.workerSessions, { job: id })])),
        harbourSpend: harbourSpendByJob(callDocs, { jobs: HARBOUR_JOB_IDS }),
        coverage: { windowRuns: history.items.length, capped: history.total > history.items.length },
        presets,
        log,
        catalog: dispatchModelCatalog,
        // LIN-4358: read per request, since names and prices come from the live catalog.
        availableModels: typeof suggestedModels === 'function' ? suggestedModels() : [],
        filter: req.query.filter === 'set' ? 'set' : 'all',
        // A refused save comes back in the session (its values kept); a refused undo comes back in `?error=`.
        flash: flash ? { message: flash.message, values: flash.values } : (errorText ? { message: errorText, values: null } : null),
        // The entry this save wrote, found in the log the page already read (LIN-3952). An id the log does not hold reads as a plain "Saved."
        savedEntry: req.query.changed ? log.find((e) => e._id === String(req.query.changed)) || null : null,
        notice: req.query.changed ? 'Saved.' : req.query.saved ? 'Preset saved.' : req.query.applied ? 'Preset applied.' : req.query.nothing ? 'Nothing to change.' : null
      };
      // What the footer's dispatch hint reads: the agent default, as a dispatch would resolve it.
      dispatchDefaults = prefillDefaults(resolveAgentFromTable(effective, null));
    }

    // The account's own email identity, read fresh (canonicalised) — never from req.session. LIN-4701: Sources reads it
    // too, for the remove ask (an account with an email stays signed in when its last workspace goes, D10).
    const accountEmails = (bodyAreaId === 'account' || bodyAreaId === 'sources') && req.session.accountId
      ? await accountStore.listEmailIdentities(req.session.accountId)
      : [];

    const flash = {
      error: changeErrorText(req.query.error),
      changed: req.query.changed ? 'Saved.' : null,
      undone: req.query.undone ? true : null,
      consentOff: req.query.consent_off === '1'
    };

    const html = renderSettingsPage({
      area: areaId,
      states,
      openRouterConnected: !!(openRouterSource === 'oauth' || openRouterSource === 'env'),
      openRouterSource,
      openRouterConsentedAt,
      deployInfo,
      urlKey: workspace.urlKey,
      workspaces: req.session.workspaces,
      featureFlags,
      workspaceFeatures,
      llmStats,
      providerContextSummary,
      providerBindings,
      providerNotice,
      dispatchDefaults,
      modelsData,
      dispatchPresets,
      dispatchModelCatalog,
      accountEmails,
      theme: cookieTheme(req),
      proxyDefault,
      flash,
      isOwner,
      running: { canTakeWork, haltMode },
      takingWork,
      keys,
      health: { problems, takingWork, traceRetentionDays },
      changeLogRows: changeRows,
      viewerAccountId: req.session?.accountId || null,
      // Gate the GitHub add affordance on the SAME shared predicate the
      // /auth/github route guard and landing hero use (LIN-761).
      githubEnabled: getProvider('github').entryCta.isConfigured(),
      jiraOAuthEnabled: getProvider('jira').entryCta.isConfigured()
    });
    res.send(html);
  }

  router.get('/workspace/:urlKey/settings', workspaceFromUrl, async (req, res) => {
    // A provider return that reached the bare index (a bookmark, an old link)
    // goes to Sources with its query intact, before the flash is read: on a
    // phone the index shows only the list, so the notice would be lost and the
    // one-shot flash spent. The target GET spends the flash.
    if (PROVIDER_QUERY_KEYS.some(k => k in req.query)) {
      const qs = new URLSearchParams(Object.entries(req.query).filter(([, v]) => typeof v === 'string')).toString();
      return res.redirect(`${settingsAreaUrl(req.workspace.urlKey, 'sources')}${qs ? `?${qs}` : ''}`);
    }
    return sendSettingsPage(req, res, null);
  });

  router.get('/workspace/:urlKey/settings/:area', workspaceFromUrl, async (req, res, next) => {
    const area = getArea(req.params.area);
    if (!area) return next();
    return sendSettingsPage(req, res, area.id);
  });

  // -------------------------------------------------------------------------
  // Periodic reviews: for everyone, so it asks why and lands in the change log.
  // Persists to workspace preferences only — never session.features or the
  // per-user store. Any member may change it (John, 24 Oct), so no owner gate.
  // -------------------------------------------------------------------------
  router.post('/workspace/:urlKey/settings/workspace-features', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { feature, enabled } = req.body || {};

    if (!feature || !isValidWorkspaceFeatureKey(feature)) {
      return badRequest.json(res, 'Invalid workspace feature key');
    }
    const area = LOGGED_WORKSPACE_FEATURES[feature];
    if (!area) {
      return badRequest.json(res, 'Unsupported workspace feature key');
    }
    const reason = reasonOf(req);
    if (!reasonOk(reason)) {
      return badRequest.json(res, 'A reason is required (up to 500 characters)');
    }

    const isEnabled = enabled === 'true' || enabled === true;
    const before = !!(await getWorkspaceFeatures({ urlKey: workspace.urlKey, store: workspacePreferencesStore }))[feature];

    try {
      const ok = await setWorkspaceFeature({ urlKey: workspace.urlKey, featureKey: feature, enabled: isEnabled, store: workspacePreferencesStore });
      if (!ok) throw new Error('setWorkspaceFeature returned false');
    } catch (err) {
      console.error('Failed to save workspace feature toggle:', err);
      return res.status(500).send(renderErrorPage('Settings Error', 'Failed to save workspace feature. Please try again.', {
        action: 'Back to settings',
        actionUrl: backTo(workspace, area)
      }));
    }

    try {
      await workspaceChangeLogStore.record({ urlKey: workspace.urlKey, setting: feature, reason, actor: actorOf(req), from: before, to: isEnabled });
    } catch (err) {
      console.error('workspace-change-log: the setting changed but its log entry could not be written', err);
      return res.redirect(backTo(workspace, area, { error: 'log_failed' }));
    }

    if (wantsJson(req)) return res.json({ ok: true, feature, enabled: isEnabled });
    return res.redirect(backTo(workspace, area, { changed: '1' }));
  });

  // -------------------------------------------------------------------------
  // Pause / stop / resume. OWNER-ONLY, in the order the Dispatch route uses:
  // mode validated first (400), then the owner gate, then the write. The store's
  // change hook (server.js `setOnChange`) records it in the change log with this
  // typed reason; a hook failure never fails the halt.
  // -------------------------------------------------------------------------
  router.post('/workspace/:urlKey/settings/running/halt', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const mode = req.body?.mode;
    if (mode !== 'resume' && !HALT_MODES.includes(mode)) {
      return badRequest.json(res, `${HALT_MODE_ERROR} (or 'resume')`);
    }

    const early = await haltRefusal(req);
    if (early) return sendRunnerRefusal(res, early);

    const reason = reasonOf(req);
    if (!reasonOk(reason)) return res.redirect(backTo(workspace, 'running', { error: 'reason' }));
    if (!workspaceHaltStore) return serverError.json(res, 'Failed to set halt');

    try {
      const refusal = await writeHalt(req, mode === 'resume' ? 'none' : mode, { reason });
      if (refusal) return sendRunnerRefusal(res, refusal);
    } catch (err) {
      console.error('Workspace halt (Settings) error:', err.message);
      return serverError.json(res, 'Failed to set halt');
    }
    return res.redirect(backTo(workspace, 'running', { changed: '1' }));
  });

  // -------------------------------------------------------------------------
  // How long prompt traces are kept (LIN-4638). OWNER-ONLY: a shorter time
  // deletes this workspace's older traces within the hour, and that cannot be
  // undone. Order: the owner gate first (a member is refused before the value
  // or the reason is looked at), then the value, then the reason, then the one
  // key write, then the change-log row with the reason.
  // -------------------------------------------------------------------------
  router.post('/workspace/:urlKey/settings/health/trace-retention', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const early = await traceRetentionRefusal(req);
    if (early) return sendOwnerRefusal(res, early);

    const days = parseTraceRetentionChoice(req.body?.days);
    if (days === undefined) return res.redirect(backTo(workspace, 'health', { error: 'retention_invalid' }));
    const reason = reasonOf(req);
    if (!reasonOk(reason)) return res.redirect(backTo(workspace, 'health', { error: 'reason' }));
    if (!workspacePreferencesStore?.setTraceRetentionDays) return serverError.json(res, 'Failed to save trace retention');

    const before = await readTraceRetention(workspace.urlKey);
    if (before === days) return res.redirect(backTo(workspace, 'health'));
    try {
      const refusal = await writeTraceRetention(req, days);
      if (refusal) return sendOwnerRefusal(res, refusal);
    } catch (err) {
      console.error('Trace retention (Settings) error:', err.message);
      return serverError.json(res, 'Failed to save trace retention');
    }
    try {
      await workspaceChangeLogStore.record({ urlKey: workspace.urlKey, setting: 'traceRetention', reason, actor: actorOf(req), from: before, to: days });
    } catch (err) {
      console.error('workspace-change-log: the setting changed but its log entry could not be written', err);
      return res.redirect(backTo(workspace, 'health', { error: 'log_failed' }));
    }
    return res.redirect(backTo(workspace, 'health', { changed: '1' }));
  });

  // -------------------------------------------------------------------------
  // Undo, for either log. `source=model` goes to ModelRoutingStore.undo
  // unchanged (it refuses on a conflict). `source=workspace` undoes a
  // periodicals change (any member) or a halt change (OWNER-ONLY: undoing a
  // stop resumes runs, which would loosen LIN-3408; the gate runs before the
  // conflict check and before any write).
  // -------------------------------------------------------------------------
  router.post('/workspace/:urlKey/settings/change-log/:source/:id/undo', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { source, id } = req.params;
    // LIN-3855: a model undo can be made from the Models page too; `back` names where to land (a whitelist, never a path).
    const back = req.body?.back === 'models' ? 'models' : 'change-log';
    const toLog = (code) => res.redirect(backTo(workspace, back, { error: code }));
    const reason = reasonOf(req);

    if (source === 'model') {
      if (!reasonOk(reason)) return toLog('reason');
      try {
        // The runnable check runs on the undo too: undoing one change can leave a later one's model unable to run.
        await modelRoutingStore.undo(id, { urlKey: workspace.urlKey, reason, actor: actorOf(req) }, runnableGuard());
      } catch (err) {
        const code = { CONFLICT: 'conflict', NOT_FOUND: 'not_found', NOT_UNDOABLE: 'not_undoable', REASON_REQUIRED: 'reason', INVALID: 'invalid' }[err?.code];
        if (!code) throw err;
        return toLog(code);
      }
      return res.redirect(backTo(workspace, back, { undone: '1' }));
    }
    if (source !== 'workspace') return badRequest.json(res, 'Unknown log');

    const entry = await workspaceChangeLogStore.getEntry(workspace.urlKey, id);
    if (!entry) return toLog('not_found');

    if (entry.setting === 'halt') {
      const refusal = await haltRefusal(req);
      if (refusal) return sendRunnerRefusal(res, refusal);
    }
    // LIN-4638: undoing to a shorter retention deletes traces, so it is the owner's too.
    if (entry.setting === 'traceRetention') {
      const refusal = await traceRetentionRefusal(req);
      if (refusal) return sendOwnerRefusal(res, refusal);
    }
    if (!reasonOk(reason)) return toLog('reason');

    // Each logged setting's write and read: the halt, and a workspace feature switch. A retired
    // setting's row (LIN-4393: the size of the move) never reaches the feature fallback below:
    // WorkspaceChangeLogStore.undo refuses it NOT_UNDOABLE before readCurrent or apply runs.
    const sinks = {
      halt: {
        apply: async (value) => {
          const refusal = await writeHalt(req, value, { quiet: true });
          if (refusal) throw new ChangeLogError('NOT_UNDOABLE', refusal.error);
        },
        read: () => readHaltMode(workspace.urlKey)
      },
      traceRetention: {
        apply: async (value) => {
          const refusal = await writeTraceRetention(req, readTraceRetentionDays(value));
          if (refusal) throw new ChangeLogError('NOT_UNDOABLE', refusal.error);
        },
        read: () => readTraceRetention(workspace.urlKey)
      }
    };
    const applyValue = sinks[entry.setting]?.apply || (async (value) => {
      const ok = await setWorkspaceFeature({ urlKey: workspace.urlKey, featureKey: entry.setting, enabled: value === true, store: workspacePreferencesStore });
      if (!ok) throw new Error('setWorkspaceFeature returned false');
    });
    const readCurrent = sinks[entry.setting]?.read || (async () => !!(await getWorkspaceFeatures({ urlKey: workspace.urlKey, store: workspacePreferencesStore }))[entry.setting]);

    try {
      await workspaceChangeLogStore.undo(id, { urlKey: workspace.urlKey, reason, actor: actorOf(req), readCurrent, apply: applyValue });
    } catch (err) {
      if (!(err instanceof ChangeLogError)) throw err;
      const code = { CONFLICT: 'conflict', NOT_FOUND: 'not_found', NOT_UNDOABLE: 'not_undoable', ALREADY_UNDONE: 'already_undone', REASON_REQUIRED: 'reason' }[err.code];
      if (!code) throw err;
      return toLog(code);
    }
    return res.redirect(backTo(workspace, 'change-log', { undone: '1' }));
  });

  return router;
}
