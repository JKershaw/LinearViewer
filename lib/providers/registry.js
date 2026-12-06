// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// Provider Registry (LIN-176 Phase 2, Subtask 1 — the Contract)
// =============================================================================
//
// A tiny name → provider-instance registry. Single-provider (Linear) this
// phase; the map shape is here so LIN-306/307 can add more without touching
// call sites.
//
// --- Init lifecycle: module-load self-registration ---------------------------
// Chosen lifecycle: each provider self-registers as a side effect of its module
// being imported (see `lib/providers/linear/index.js`, which calls
// `registerProvider(linearProvider)` at module scope). There is NO explicit
// "register all providers" call at server startup.
//
// Why this over explicit startup registration:
//   * The dashboard already boots by importing `lib/linear.js`, which is now a
//     shim that re-exports from the Linear provider module. That import alone
//     pulls in the provider and triggers its self-registration — so the
//     registry is populated for free, with no new wiring in server.js.
//   * Zero behavior change is the hard constraint this phase. An explicit
//     startup call would be a new boot step that could be forgotten or ordered
//     wrong; piggy-backing on the existing import graph cannot regress.
//   * This matters for LIN-331: when consumers migrate to `getProvider('linear')`
//     they only need to ensure the provider module is in their import graph
//     (it already is, transitively), not to add a registration step.
//
// Trade-off: registration is import-order-dependent. In practice the provider
// module is imported eagerly via the shim before any `getProvider` call runs,
// so this is not a problem. If a future provider must register without being
// imported by the shim, switch to explicit startup registration then.

const providers = new Map()

/**
 * Register a provider instance under its `.name`.
 * Idempotent: re-registering the same name overwrites (last write wins).
 * @param {{name: string}} provider - A ProviderInterface instance.
 * @returns {{name: string}} The registered provider (for chaining).
 */
export function registerProvider(provider) {
  if (!provider || typeof provider.name !== 'string' || !provider.name) {
    throw new Error('registerProvider: provider must have a non-empty string name')
  }
  providers.set(provider.name, provider)
  return provider
}

/**
 * Look up a registered provider by name.
 * @param {string} name
 * @returns {object|undefined} The provider instance, or undefined if unknown.
 */
export function getProvider(name) {
  return providers.get(name)
}

/**
 * All registered provider instances.
 * @returns {object[]}
 */
export function getAllProviders() {
  return [...providers.values()]
}

/**
 * The legacy back-compat default provider (LIN-561). Resolving an absent
 * `workspace.provider` to Linear is a deliberate, documented fallback — NOT an
 * implicit "everything is Linear" assumption — kept so legacy workspaces (no
 * `provider` field) and the unauthenticated landing page (no workspace at all)
 * keep resolving to the historical single provider, byte-identically. Whether to
 * retire it once every workspace carries an explicit provider is an open question
 * tracked with the broader per-workspace provider-selection work (LIN-306).
 */
const LEGACY_DEFAULT_PROVIDER = 'linear'

/**
 * Is `name` a provider Harbour registers today? The one test for "a stored
 * provider name Harbour no longer knows" (LIN-4696): a removed provider (the board
 * provider LIN-4696 removed was the first) leaves its name on stored rows, and every seam that
 * reads one asks this rather than keeping a list of retired names.
 * @param {string} [name]
 * @returns {boolean}
 */
export function isRegisteredProvider(name) {
  return typeof name === 'string' && providers.has(name)
}

/**
 * Resolve the provider for a workspace, falling back to the legacy default
 * provider ({@link LEGACY_DEFAULT_PROVIDER}) ONLY when the workspace names no
 * provider at all.
 *
 * Centralizes the fallback used by every render surface (dashboard, swipe)
 * so they resolve provider display strings identically (LIN-177 S3).
 *
 * A workspace that names a provider Harbour does not register (a provider since
 * removed, LIN-4696) resolves to `undefined`, never to Linear: the old
 * `get(name) || get('linear')` handed such a workspace's stored credential to
 * the Linear provider, which sent it to api.linear.app. Such entries are refused
 * where they enter a session (`dropUnregisteredProviderEntries`, lib/workspace.js;
 * the account restore, lib/account-workspace-restore.js); this is the backstop.
 * Callers that read `?.ui` fall back to their defaults; a data call throws, and
 * no request leaves.
 *
 * @param {{provider?: string}} [workspace]
 * @returns {object|undefined} Provider instance; the legacy default when no
 *   provider is named; undefined when the named provider is not registered.
 */
export function getProviderForWorkspace(workspace) {
  const name = workspace?.provider
  if (name) return providers.get(name)
  return providers.get(LEGACY_DEFAULT_PROVIDER)
}
