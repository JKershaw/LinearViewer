// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Workspace preferences storage module.
 * Stores workspace-level preferences in MongoDB, keyed by Linear workspace urlKey.
 * Supports both MongoDB (production) and MangoDB (file-based, development).
 *
 * Unlike user preferences (per-user, cross-device), workspace preferences are
 * shared across every user connected to the same Linear organization, so
 * settings like the chosen AI model apply uniformly to UI and proxy traffic.
 *
 * Schema:
 * {
 *   _id: string,           // Linear workspace urlKey (primary key)
 *   preferences: Object,   // Workspace preferences object (e.g. { modelId })
 *   createdAt: Date,       // First created timestamp
 *   updatedAt: Date        // Last updated timestamp
 * }
 *
 * ## Ownership (LIN-1331, Phase E)
 *
 * Rule: a setting shared by everyone in the workspace is **workspace-owned**
 * (belongs here); a setting that follows the person wherever they go is
 * **account-owned** (belongs in user-preferences.js instead, see the ownership
 * block there).
 *
 * Per-setting classification:
 * - `modelId` — workspace-owned; the shared AI model, applied uniformly to UI
 *   and proxy traffic (LIN-283).
 * - `aiModelOverrides.byKind` — workspace-owned; shared per-operation model
 *   overrides.
 * - `features` (this store's set) — workspace-owned, **per-workspace** flags,
 *   read exclusively through `getWorkspaceFeatures`/`isWorkspaceFeatureEnabled`
 *   and never from session state. This is a deliberate, documented duality
 *   with the separate per-user `features` set in user-preferences.js (see
 *   `lib/feature-defaults.js:7-16`) — do **not** merge them; collapsing the
 *   two sets is LIN-282's job, not this store's.
 * - `dispatchDefaults` — workspace-owned; shared default dispatch model/harness.
 * - `traceRetentionDays` — workspace-owned (LIN-4638); how long this
 *   workspace's prompt traces are kept, null or absent for forever. Written
 *   one key at a time by the owner only (`setTraceRetentionDays`); its meaning
 *   lives in lib/prompt-trace-retention.js.
 * - `sizePolicy` — retired (LIN-4368 added it, LIN-4393 removed the setting): it may still be
 *   stored, and nothing reads it. The policy is built in (lib/prompt-template-defs.js
 *   STANDING_SIZE_POLICY); no migration.
 *
 * NO-PROVIDER-KEY INVARIANT: this store never persists a personal provider
 * connection, by design — such a connection follows the account unless
 * explicitly workspace-scoped, and none of the settings above are. The
 * account owns that connection (see the ownership block in
 * user-preferences.js); this store only *consumes* it, via the account-keyed
 * resolver `getWorkspaceOpenRouterKey` (`lib/openrouter-key-resolver.js`) —
 * never by storing a copy here. The `openrouter` references in this file
 * (`resolveFreeTierModel`, `OPENROUTER_FREE_TIER_MODEL`) are a free-tier
 * **model id**, not a personal connection, and do not weaken this invariant.
 * Structurally pinned by a field-name guard test under `tests/unit/`
 * (zero matches expected).
 */

import { DEFAULT_MODEL, resolveFreeTierModel } from './openrouter.js';
import { WORKSPACE_FEATURE_DEFAULTS, isValidWorkspaceFeatureKey } from './feature-defaults.js';
import { DISPATCH_DEFAULT_KINDS } from './prompt-templates.js';
import {
  AI_OPERATION_KINDS, resolveFromRows, resolveAgentFromTable, resolveHarbourFromTable, tableFromPreferences, effortNotAppliedForRow
} from './model-routing.js';

// Moved to lib/model-routing.js with its comment (LIN-3853), so the migration can name it
// without an import cycle; re-exported so every importer keeps working.
export { AI_OPERATION_KINDS };

/**
 * Workspace preferences store for persisting workspace-scoped settings.
 * Works with both MongoDB and MangoDB (file-based MongoDB-like storage).
 */
export class WorkspacePreferencesStore {
  /**
   * Creates a new workspace preferences store instance.
   *
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection for storing preferences
   * @param {Object} [options.routingStore] - the model-routing store (LIN-3853). When present the
   *   model resolvers below read it; the old preference fields are only its migration source.
   */
  constructor(options = {}) {
    this.collection = options.collection;
    this.routingStore = options.routingStore || null;
  }

  /**
   * The workspace's model-routing table (LIN-3853), migrated lazily from the old fields.
   * Never cached here: a reset or a second instance must be seen by the next resolve.
   * A store fault answers with the empty table, as getWorkspacePreferences answers {}.
   */
  async getRoutingTable(urlKey) {
    if (!this.routingStore) return tableFromPreferences(await this.getWorkspacePreferences(urlKey));
    try {
      return await this.routingStore.getTable(urlKey);
    } catch (err) {
      console.error('Error fetching model routing table:', err);
      return tableFromPreferences({});
    }
  }

  /**
   * Retrieves workspace preferences by urlKey.
   * Returns an empty object if no preferences exist for the workspace.
   *
   * @param {string} urlKey - The Linear workspace urlKey
   * @returns {Promise<Object>} Workspace preferences object (empty if not found)
   */
  async getWorkspacePreferences(urlKey) {
    if (!urlKey) {
      console.warn('getWorkspacePreferences called without urlKey');
      return {};
    }

    try {
      const doc = await this.collection.findOne({ _id: urlKey });
      return doc?.preferences || {};
    } catch (err) {
      console.error('Error fetching workspace preferences:', err);
      return {};
    }
  }

  /**
   * Saves workspace preferences for a urlKey.
   * Uses upsert to create new document or update existing one.
   * Automatically manages createdAt and updatedAt timestamps.
   *
   * @param {string} urlKey - The Linear workspace urlKey
   * @param {Object} preferences - Preferences object to save
   * @returns {Promise<boolean>} True if save succeeded, false otherwise
   */
  async saveWorkspacePreferences(urlKey, preferences) {
    if (!urlKey) {
      console.warn('saveWorkspacePreferences called without urlKey');
      return false;
    }

    try {
      const now = new Date();
      await this.collection.updateOne(
        { _id: urlKey },
        {
          $set: {
            preferences,
            updatedAt: now
          },
          $setOnInsert: {
            createdAt: now
          }
        },
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error saving workspace preferences:', err);
      return false;
    }
  }

  /**
   * Sets one workspace feature flag (`$set` on `preferences.features.<key>`),
   * leaving every other preference and flag as it is, including one written
   * between this call's start and its write. A key that is not a plain name
   * (empty, or with a dot or `$`, which would reach into another path) is refused.
   *
   * @param {string} urlKey
   * @param {string} featureKey
   * @param {boolean} enabled
   * @returns {Promise<boolean>} True if the save succeeded, false otherwise
   */
  async setFeatureFlag(urlKey, featureKey, enabled) {
    if (!urlKey) {
      console.warn('setFeatureFlag called without urlKey');
      return false;
    }
    if (typeof featureKey !== 'string' || !/^[A-Za-z0-9_-]+$/.test(featureKey)) {
      console.warn('setFeatureFlag called with an unusable feature key');
      return false;
    }
    try {
      const now = new Date();
      await this.collection.updateOne(
        { _id: urlKey },
        { $set: { [`preferences.features.${featureKey}`]: enabled === true, updatedAt: now }, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error saving workspace feature:', err);
      return false;
    }
  }

  /**
   * Sets how long the workspace keeps its prompt traces (LIN-4638): `days` is a
   * number, or null for forever. One key only (`$set` on
   * `preferences.traceRetentionDays`), never a whole-document read-merge-write,
   * so a concurrent write of another preference is not lost (the LIN-4643
   * lesson, docs/areas/auth-accounts-and-workspaces.md). The caller validates
   * the value (lib/prompt-trace-retention.js) and gates the write to the owner.
   * Throws on a store failure, so the caller logs nothing it did not write.
   *
   * @param {string} urlKey
   * @param {number|null} days
   * @returns {Promise<void>}
   */
  async setTraceRetentionDays(urlKey, days) {
    if (!urlKey) throw new Error('setTraceRetentionDays needs a urlKey');
    const now = new Date();
    await this.collection.updateOne(
      { _id: urlKey },
      { $set: { 'preferences.traceRetentionDays': days ?? null, updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
  }

  /**
   * Every workspace with a trace retention stored (LIN-4638), as
   * `{ urlKey, days }` with `days` raw: the sweep decides what a value means.
   * Unlike `getWorkspacePreferences` this throws on a store failure, so a failed
   * read sweeps nothing rather than reading as "no workspaces".
   *
   * @returns {Promise<Array<{urlKey: string, days: *}>>}
   */
  async listTraceRetentionSettings() {
    const docs = await this.collection.find(
      { 'preferences.traceRetentionDays': { $type: 'number' } },
      { projection: { 'preferences.traceRetentionDays': 1 } }
    ).toArray();
    return docs.map(d => ({ urlKey: d._id, days: d.preferences?.traceRetentionDays }));
  }

  /**
   * Deletes workspace preferences for a urlKey.
   *
   * @param {string} urlKey - The Linear workspace urlKey
   * @returns {Promise<boolean>} True if delete succeeded, false otherwise
   */
  async deleteWorkspacePreferences(urlKey) {
    if (!urlKey) {
      console.warn('deleteWorkspacePreferences called without urlKey');
      return false;
    }

    try {
      await this.collection.deleteOne({ _id: urlKey });
      return true;
    } catch (err) {
      console.error('Error deleting workspace preferences:', err);
      return false;
    }
  }
}

/**
 * Resolves the AI model for a workspace. This is the single source of truth
 * for model selection — every LLM call site (UI and proxy) should use it.
 *
 * Free-tier requests must never bill an arbitrary workspace-preferred model
 * against the operator's shared free-tier key (LIN-513). When `forceDefault`
 * is truthy, this returns the free-tier model immediately, before any prefs
 * lookup — so the clamp lives here, in one place, and every billed call site
 * just threads its already-computed `isFreeTier` flag through. Non-free-tier
 * callers omit the flag and keep honoring the workspace preference.
 *
 * The clamped-to value is resolveFreeTierModel() (LIN-1333): DEFAULT_MODEL
 * unless the operator set a curated OPENROUTER_FREE_TIER_MODEL. Only that value
 * is configurable — the precedence above is unchanged, so free tier still
 * ignores both the workspace preference and any per-request override.
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {WorkspacePreferencesStore} options.workspacePreferencesStore - The store
 * @param {boolean} [options.forceDefault] - When true, clamp to the free-tier model
 *   regardless of stored workspace preference (free-tier billing guard)
 * @returns {Promise<string>} The chosen model ID, or DEFAULT_MODEL if unset
 */
/**
 * The routing table for a resolver: the store's when it has one, otherwise the same pure
 * migration over the old fields, unpersisted. That second branch is for callers that
 * hand the resolvers a bare `{ getWorkspacePreferences }`; production always has the store
 * and a test pins that the two answer identically.
 */
async function routingTableFor(store, urlKey) {
  if (typeof store.getRoutingTable === 'function') return store.getRoutingTable(urlKey);
  return tableFromPreferences(await store.getWorkspacePreferences(urlKey));
}

export async function resolveWorkspaceModel({ urlKey, workspacePreferencesStore, forceDefault = false }) {
  // Free tier clamps to its own configured model; a missing urlKey/store is NOT
  // free tier — it just can't resolve a preference, so it keeps DEFAULT_MODEL.
  if (forceDefault) {
    return resolveFreeTierModel();
  }
  if (!urlKey || !workspacePreferencesStore) {
    return DEFAULT_MODEL;
  }
  // Job-less: the workspace-wide Harbour value (the old `prefs.modelId`).
  const table = await routingTableFor(workspacePreferencesStore, urlKey);
  return resolveHarbourFromTable(table, null).model || DEFAULT_MODEL;
}

// =============================================================================
// Per-operation AI model overrides (LIN-1145)
//
// Workspace-scoped per-operation model overrides live under
// preferences.aiModelOverrides on this same store, shaped as:
//   { byKind: { recommend: { model }, 'run-summary': { model }, ... } }
// Each defined AI operation resolves its model via
// byKind[op].model ?? modelId ?? DEFAULT_MODEL. The free-tier clamp still
// forces DEFAULT_MODEL for all operations when applicable. Workspaces
// without aiModelOverrides continue working identically.
//
// LIN-3853: these fields are now only the migration source. The model-routing
// table holds the same values (an override is the job's own model, modelId the
// group default), the resolvers read the table, and the Settings form writes it.
// =============================================================================

/**
 * Resolves the effective AI model for a specific workspace operation.
 * Per-operation override takes precedence over the workspace global default
 * (prefs.modelId), which in turn falls back to DEFAULT_MODEL.
 *
 * Precedence: the job's own model, then its group's (the old byKind[opKind].model, then
 * modelId), then DEFAULT_MODEL.
 * forceDefault clamps every operation to the free-tier model (billing guard) —
 * resolveFreeTierModel(), i.e. DEFAULT_MODEL unless the operator set a curated
 * OPENROUTER_FREE_TIER_MODEL (LIN-1333).
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {WorkspacePreferencesStore} options.workspacePreferencesStore - The store
 * @param {string} options.opKind - The operation kind (one of AI_OPERATION_KINDS)
 * @param {boolean} [options.forceDefault] - When true, clamp to the free-tier model
 *   regardless of stored workspace preference (free-tier billing guard)
 * @returns {Promise<string>} The chosen model ID, or DEFAULT_MODEL if unset
 */
export async function resolveAiOperationModel({ urlKey, workspacePreferencesStore, opKind, forceDefault = false }) {
  // Free tier clamps to its own configured model; a missing urlKey/store is NOT
  // free tier — it just can't resolve a preference, so it keeps DEFAULT_MODEL.
  if (forceDefault) {
    return resolveFreeTierModel();
  }
  if (!urlKey || !workspacePreferencesStore) {
    return DEFAULT_MODEL;
  }
  // The job's own model, then its group's (LIN-3853). A job the table does not know, or a
  // caller with none, gets the workspace-wide value.
  const table = await routingTableFor(workspacePreferencesStore, urlKey);
  return resolveHarbourFromTable(table, opKind).model || DEFAULT_MODEL;
}

/**
 * The model resolver the background precomputes (session-summary, run-paragraph) are
 * handed (LIN-3856, D2): `({ urlKey, jobId, isFreeTier }) => modelId`. The one place the
 * `jobId → opKind` mapping and the free-tier clamp live for them, so the code the tests
 * run is the code `server.js` wires. The clamp stays a per-call-site convention, not a
 * gate inside resolveAiOperationModel.
 *
 * @param {WorkspacePreferencesStore} workspacePreferencesStore
 */
export function jobModelResolver(workspacePreferencesStore) {
  return ({ urlKey, jobId, isFreeTier }) =>
    resolveAiOperationModel({
      urlKey,
      workspacePreferencesStore,
      opKind: jobId,
      forceDefault: isFreeTier
    });
}

// =============================================================================
// Workspace feature toggles
//
// Workspace-scoped feature flags live under preferences.features on this same
// store. They are read exclusively through the helpers below and must never be
// resolved from session state or the per-user FEATURES set — that isolation is
// the whole point of the workspace-features path. Defaults come from
// WORKSPACE_FEATURE_DEFAULTS in lib/feature-defaults.js.
// =============================================================================

/**
 * Resolves the merged workspace feature flags for a workspace: the defaults
 * overlaid with any saved per-workspace overrides. Unknown keys in the stored
 * override are ignored so the returned shape always matches the defaults.
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {WorkspacePreferencesStore} options.store - The workspace preferences store
 * @returns {Promise<Object>} Feature flags with every workspace key present
 */
export async function getWorkspaceFeatures({ urlKey, store }) {
  if (!urlKey || !store) {
    return { ...WORKSPACE_FEATURE_DEFAULTS };
  }
  const prefs = await store.getWorkspacePreferences(urlKey);
  const overrides = prefs.features || {};
  return {
    ...WORKSPACE_FEATURE_DEFAULTS,
    ...Object.fromEntries(
      Object.entries(overrides).filter(([key]) => isValidWorkspaceFeatureKey(key))
    )
  };
}

/**
 * Reader for a single workspace feature flag. Consults WorkspacePreferencesStore
 * via `store`, falling back to WORKSPACE_FEATURE_DEFAULTS when no override is set.
 * Never reads from session.features or any per-user state.
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {string} options.featureKey - The workspace feature key (e.g. 'periodicals')
 * @param {WorkspacePreferencesStore} options.store - The workspace preferences store
 * @returns {Promise<boolean>} True if the feature is enabled for the workspace
 */
export async function isWorkspaceFeatureEnabled({ urlKey, featureKey, store }) {
  const features = await getWorkspaceFeatures({ urlKey, store });
  return features[featureKey] === true;
}

/**
 * Writer for a single workspace feature flag. Writes that one key
 * (`$set` on `preferences.features.<key>`), never a whole-document
 * read-merge-write, so an overlapping write of another preference (the owner's
 * `traceRetentionDays`, a model id) is not put back to what this call read
 * (the LIN-4643 lesson, LIN-4638 finding bb4cd702). Every other preference key
 * and every other feature flag is untouched.
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {string} options.featureKey - The workspace feature key to set
 * @param {boolean} options.enabled - Desired state
 * @param {WorkspacePreferencesStore} options.store - The workspace preferences store
 * @returns {Promise<boolean>} True if the save succeeded
 */
export async function setWorkspaceFeature({ urlKey, featureKey, enabled, store }) {
  if (!urlKey || !store) {
    return false;
  }
  return store.setFeatureFlag(urlKey, featureKey, enabled === true);
}

// =============================================================================
// Dispatch model/harness defaults (LIN-1094)
//
// Workspace-scoped defaults for the dispatch `model`/`harness` fields live
// under preferences.dispatchDefaults on this same store, shaped as:
//   { model, harness, byKind: { <DISPATCH_DEFAULT_KINDS key>: { model, harness } } }
// Both fields stay opaque strings (no registry/validation), matching the
// dispatch item's own model/harness fields. `byKind` is scoped to
// DISPATCH_DEFAULT_KINDS — the PROMPT_TEMPLATES step-kinds plus `autopilot`
// (LIN-1278, a first-class dispatch kind users configure a default for);
// defer/periodical/custom pass-through kinds are not user-configurable "types"
// and never look up a per-kind override. Writing dispatchDefaults uses the plain read-merge-
// write already used for modelId above (features and traceRetentionDays are written one key at a time; no dedicated writer here —
// the settings UI that writes this key lands separately in LIN-1095).
// =============================================================================

/**
 * Pure routing resolver (LIN-1390 S2): resolves the effective model/harness
 * for a `config` object (any `{ model, harness, byKind }`-shaped routing
 * config — workspace dispatchDefaults today, a dispatch preset's config
 * later) and a prompt `kind`, applying precedence: per-kind override, then
 * top-level default, then `null`. `byKind[kind]` is honored ONLY when `kind`
 * is one of DISPATCH_DEFAULT_KINDS — an unconfigurable pass-through kind
 * (e.g. `custom`) always falls through to the top-level default, even if a
 * stray `byKind` entry exists for it.
 *
 * Pure and network-free — no store access, so it is reusable for any future
 * routing-config source (e.g. dispatch presets) without threading a store
 * through it.
 *
 * @param {Object} config - `{ model?, harness?, effort?, byKind?: { [kind]: { model?, harness?, effort? } } }`
 * @param {string} [kind] - The dispatch item's prompt kind
 * @returns {{model: string|null, harness: string|null, effort: string|null}}
 */
export function resolveRoutingFromConfig(config, kind, options = {}) {
  const cfg = config || {};
  const byKind = (kind && DISPATCH_DEFAULT_KINDS.includes(kind) && cfg.byKind?.[kind]) || {};

  // Harness resolves first and unchanged — per-kind row, then workspace-wide, then null. It is the
  // key every model-eligibility decision below is made against, which is why it cannot itself depend
  // on the model.
  // (resolveFromRows: `byKind.harness ?? cfg.harness ?? null`.)

  // LIN-1694: model is resolved ROW-ATOMICALLY, not as an independent chain. Each level here is a
  // row (`{model, harness}`); a row SCOPED to a harness other than the one in force may not donate
  // its model. Without this, an explicit `harness: 'claude-code'` on the dispatch still imported the
  // `model` from the workspace's `opencode` row — the live crossed pair that shipped
  // `claude --model deepseek-v4-pro`.
  //
  // `harnessInForce` is supplied by the caller when the winning harness is decided ABOVE this config
  // (an explicit dispatch field, a preset, an inherited anchor). Omitted/null, the harness the rows
  // state keys the eligibility check instead (LIN-3966, `resolveFields`), so a standalone call cannot
  // read a model across a harness its own rows state.
  //
  // Closed by LIN-3966 (the LIN-1694 review F2 pair): a `byKind` row with a scoped model no longer
  // donates across a `cfg` row's harness when both come from the SAME config. A stated blank harness
  // (`''`, or whitespace) is the default harness, which is what runs, so it keys eligibility on that.
  // Not a cross, by design: a row with no harness at all (LIN-1111 inherit) donates, and so takes the
  // harness a later row states.
  //
  // A blank harness on a row means "inherit" (LIN-1111's escape hatch), so such a row is unscoped
  // and always donates. An ineligible row is SKIPPED rather than terminal: the next row down still
  // answers, so a workspace-wide model keeps serving a harness its per-kind row was never scoped to.
  const harnessInForce = options.harnessInForce ?? null;

  // Model and effort (LIN-2615) resolve the same way, row by row and byKind-then-top-level.
  // No additional anchor tier here (that stays a dispatch-factory.js-only concept); this
  // function only ever sees the workspace config. The loop itself is shared with the
  // model-routing table (resolveFromRows, LIN-3853), so there is one copy of it.
  return resolveFromRows([byKind, cfg], { harnessInForce });
}

/**
 * LIN-3857 (D3): the efforts a saved dispatch-preset config stores that the harness it resolves to
 * would ignore, as `[{ kind, requested, harness }]` (`kind: null` is the top-level row). Resolves
 * ungated, HARNESS FIRST and then effort with that harness in force, so a config-scoped effort is
 * judged against the harness it will really run on and is not misflagged.
 */
export function effortNotAppliedForConfig(config) {
  const out = [];
  const check = (kind) => {
    const { harness } = resolveRoutingFromConfig(config, kind);
    const { effort } = resolveRoutingFromConfig(config, kind, { harnessInForce: harness });
    const notApplied = effortNotAppliedForRow({ harness, effort });
    if (notApplied) out.push({ kind, requested: notApplied.stored, harness: notApplied.harness });
  };
  check(null);
  for (const kind of DISPATCH_DEFAULT_KINDS) {
    if (config?.byKind?.[kind]) check(kind);
  }
  return out;
}

/**
 * Resolves the effective dispatch model/harness defaults for a workspace and
 * prompt `kind`, applying precedence: per-kind override, then workspace-wide
 * default, then `null`. This is the single read seam the routes/dispatch.js
 * POST handler uses to fill in blank incoming model/harness values — no other
 * call site should re-implement this precedence.
 *
 * A thin read + delegate: fetches the workspace's stored `dispatchDefaults`
 * and hands it to the pure `resolveRoutingFromConfig` resolver above.
 * Behavior is byte-identical to before the S2 extraction.
 *
 * @param {Object} options
 * @param {string} options.urlKey - The Linear workspace urlKey
 * @param {string} [options.kind] - The dispatch item's prompt kind
 * @param {WorkspacePreferencesStore} options.store - The workspace preferences store
 * @param {string|null} [options.harnessInForce] - LIN-1694: the harness already settled by a
 *   higher-precedence source, if any. A stored row scoped to a different harness will not donate
 *   its `model`. Null/omitted: nothing is in force above, so the harness the rows state keys the
 *   check (LIN-3966); a row with no harness at all is the harness source itself.
 * @returns {Promise<{model: string|null, harness: string|null, effort: string|null}>}
 */
export async function resolveDispatchDefaults({ urlKey, kind, store, harnessInForce = null }) {
  const { values } = await resolveDispatchDefaultsWithSources({ urlKey, kind, store, harnessInForce });
  return values;
}

/**
 * LIN-3833: `resolveDispatchDefaults` with the row each field came from (`job`, `group`, `default`
 * or `none`), for the run control's "where it comes from" line. `values` is exactly what
 * `resolveDispatchDefaults` returns; the public shape stays byte-pinned. `settleHarness` is passed
 * through to `resolveFields` (opt-in; see there).
 *
 * @returns {Promise<{values: {model: string|null, harness: string|null, effort: string|null},
 *   sources: {model: string, harness: string, effort: string}}>}
 */
export async function resolveDispatchDefaultsWithSources({ urlKey, kind, store, harnessInForce = null, settleHarness = null }) {
  const none = { model: null, harness: null, effort: null };
  const noneSources = { model: 'none', harness: 'none', effort: 'none' };
  if (!urlKey || !store) {
    return { values: none, sources: noneSources };
  }
  // The job's own row, then its group's (LIN-3853); same row-atomic rules as the config above.
  const table = await routingTableFor(store, urlKey);
  const { model, harness, effort, sources } = resolveAgentFromTable(table, kind, { harnessInForce, settleHarness });
  return { values: { model, harness, effort }, sources };
}
