// SPDX-License-Identifier: AGPL-3.0-or-later
import { validateWorkspaceUrlKey } from './workspace.js';

// The provider kinds a registry row may record (lib/workspace.js provider names). Pinned equal to the registered
// providers (tests/unit/lin-4696-unregistered-provider.test.js), so a removed provider cannot stay behind here.
export const REGISTRY_PROVIDERS = Object.freeze(['linear', 'github', 'jira', 'local']);

/**
 * Workspace store: the durable workspace record (LIN-1328, Phase B of
 * LIN-1326). Today a `Workspace` (lib/workspace.js) lives only inside the
 * Express session, on the session collection's rolling 30-day TTL — this
 * store is where it gets a durable home.
 *
 * Schema (one document per workspace):
 * {
 *   _id:       string,   // workspace.id — the model's existing identity (lib/workspace.js:86,104)
 *   urlKey:    string,   // separate indexed lookup field; every existing side table joins on it
 *   bindings:  ProviderBinding[],   // LIN-562 shape ({provider, scope, ...}), WITHOUT credentials (LIN-4661)
 *   ...        // the rest of the existing Workspace shape (lib/workspace.js), minus its credentials
 *   createdAt: Date,
 *   updatedAt: Date
 * }
 *
 * Mirrors `lib/account-store.js` (Phase A) conventions: class +
 * `constructor({collection})`, explicit result objects for failure-bearing
 * operations, plain `null` for missing point reads, no throws.
 *
 * The same collection also holds the urlKey REGISTRY (LIN-3700, step 1 of
 * LIN-3394): one row per urlKey, `_id` = urlKey, exactly
 * `{_id, id, urlKey, provider, createdAt, updatedAt}`, written only by
 * `registerWorkspace` through `lib/workspace-registry.js`. It stays
 * informational: no bind, session or redirect depends on it, and a missing
 * row keeps every reader's old behaviour. Two read it:
 * `lib/workspace-people.js` (through `getWorkspaceByUrlKey`, LIN-4493), and the
 * signed-out connection-first arm (`getRegistryEntry`, LIN-4688), which uses
 * its `provider` only when it is `linear` or `jira`. Two deletes reach it,
 * both by urlKey through the erasure INVENTORY (`deleteInventoryRows`,
 * lib/account-erasure.js): a Full account erasure of a workspace its owner
 * holds alone, and the hourly sweep of abandoned local-only accounts
 * (LIN-4686, lib/abandoned-local-accounts.js). A deleted row is the
 * missing-row case: the signed-out arm falls back to `linear`. Nothing else
 * deletes it (LIN-1328/1329/1330 below still hold for the workspace record
 * itself).
 *
 * Phase B only for everything else: no session read site is wired to this
 * store — the cutover is LIN-1330 (Phase D). The durable collection and the
 * session blob intentionally coexist until then.
 */

/**
 * The credential-bearing fields of a session `Workspace` (lib/workspace.js):
 * the scalar mirror and the legacy top-level tokens. A binding's own
 * `credentials` go too.
 */
const WORKSPACE_CREDENTIAL_FIELDS = ['credentials', 'accessToken', 'refreshToken', 'apiToken'];

/**
 * The workspace as this store persists it (LIN-1522, LIN-4661,
 * finding-5d926f38): every credential removed, the workspace-level ones and
 * each binding's. A durable workspace record is a scope, never a credential
 * store; credentials live encrypted in `owner-credentials` and `connections`.
 * Exported for the purge script, which uses the same list to find rows written
 * before this.
 *
 * @param {Object} workspace
 * @returns {Object}
 */
export function withoutCredentials(workspace) {
  const out = { ...workspace };
  for (const field of WORKSPACE_CREDENTIAL_FIELDS) delete out[field];
  if (Array.isArray(out.bindings)) {
    out.bindings = out.bindings.map((binding) => {
      if (!binding || typeof binding !== 'object') return binding;
      const { credentials: _credentials, ...rest } = binding;
      return rest;
    });
  }
  return out;
}

/** A dotted `$set` key that reaches into a credential field or a binding's credentials. */
function isCredentialPath(key) {
  return WORKSPACE_CREDENTIAL_FIELDS.includes(key.split('.')[0]) || /^bindings\.\d+\.credentials(\.|$)/.test(key);
}

/**
 * Does a `workspaces` row hold any credential (the purge script's test)? Read
 * in code, not as a database filter, so it means the same on MongoDB and
 * MangoDB for the array path `bindings[].credentials`.
 *
 * @param {Object} row
 * @returns {boolean}
 */
export function workspaceRowHoldsCredentials(row) {
  if (!row || typeof row !== 'object') return false;
  if (WORKSPACE_CREDENTIAL_FIELDS.some((field) => row[field] !== undefined)) return true;
  return Array.isArray(row.bindings) && row.bindings.some((binding) => binding && typeof binding === 'object' && binding.credentials !== undefined);
}

export class WorkspaceStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - MongoDB/MangoDB collection instance.
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /**
   * Persist a new durable workspace record. Atomic upsert on the
   * caller-supplied `workspace.id`, not check-then-insert: two concurrent
   * creates for the same id must produce exactly one winner with no
   * unhandled duplicate-key throw, which a check-then-insert can't guarantee
   * (LIN-1337). `_id` is deliberately kept OUT of `$setOnInsert` — MongoDB
   * rejects an attempt to modify the immutable `_id` field via update — and
   * lives only in the filter. `returnDocument: 'before'` is what preserves
   * the existing W2 contract: `null` means this call created the document,
   * a non-null pre-image means a prior document already existed and this
   * call must not overwrite it. `insertFields` spreads `workspace` as-is
   * (its own `id` included) rather than destructuring `id` out: `_id` and
   * `id` are distinct field names, so keeping `id` in the doc alongside
   * `_id` isn't the immutable-field conflict `_id` itself would be — and
   * matches the pre-LIN-1337 persisted shape (`{...workspace, _id, ...}`)
   * that callers reading `.id` off a fetched workspace still rely on.
   *
   * LIN-4661: the workspace is stored {@link withoutCredentials}. Production
   * never calls this (only `routes/test.js`), but a caller that did would
   * otherwise write every binding's token here in plaintext.
   * @param {import('./workspace.js').Workspace} workspace - The workspace shape to store; its credentials are dropped.
   * @returns {Promise<{ok: true, workspace: Object}|{ok: false, reason: string}>}
   */
  async createWorkspace(workspace) {
    const now = new Date();
    // Everything lives in $setOnInsert, including createdAt/updatedAt: on a
    // losing concurrent call (the doc already exists) this must be a no-op,
    // never touch the existing document's fields.
    // LIN-4535 (finding-85c8d859): a workspace made after this boot has its comment cutover at its creation, so its older
    // comments are never ingested as findings (setCommentCutoversIfAbsent covers the workspaces made before the boot).
    const insertFields = { ...withoutCredentials(workspace), createdAt: now, updatedAt: now, commentCutoverAt: now };

    const before = await this.collection.findOneAndUpdate(
      { _id: workspace.id },
      { $setOnInsert: insertFields },
      { upsert: true, returnDocument: 'before' }
    );

    if (before) return { ok: false, reason: 'workspace-exists' };
    return { ok: true, workspace: { ...insertFields, _id: workspace.id } };
  }

  /**
   * Record "this urlKey belongs to this workspace id" (LIN-3700, step 1 of
   * LIN-3394): ONE row per urlKey, `_id` = urlKey, as `workspace-halt` does.
   * One atomic upsert (not check-then-insert), so two concurrent first
   * registers of a key produce one `created: true` and no duplicate-key throw.
   * A re-bind (remove then re-add, or a new workspace id for the same key)
   * updates `id`, `provider` and `updatedAt` and keeps `createdAt`. The row is
   * exactly the six fields, so a unique index on `urlKey` matches the data by
   * construction; the caller's object is never spread, so no token can land here.
   * `urlKey` is compared exactly — `validateWorkspaceUrlKey` is case-insensitive.
   * @param {{id: string, urlKey: string, provider: string}} entry
   * @returns {Promise<{ok: true, created: boolean, idChanged: boolean}|{ok: false, reason: string}>}
   */
  async registerWorkspace({ id, urlKey, provider } = {}) {
    if (typeof id !== 'string' || !id) return { ok: false, reason: 'invalid-id' };
    if (!validateWorkspaceUrlKey(urlKey) || urlKey !== urlKey.toLowerCase()) {
      return { ok: false, reason: 'invalid-urlkey' };
    }
    if (!REGISTRY_PROVIDERS.includes(provider)) return { ok: false, reason: 'invalid-provider' };

    const now = new Date();
    const write = () => this.collection.findOneAndUpdate(
      { _id: urlKey },
      { $set: { id, urlKey, provider, updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true, returnDocument: 'before' }
    );
    let before;
    try {
      before = await write();
    } catch (err) {
      // Two concurrent first upserts of one `_id`: the loser sees a duplicate-key
      // error; its retry matches the winner's row and updates it.
      if (err?.code !== 11000) throw err;
      before = await write();
    }
    return { ok: true, created: !before, idChanged: !!before && before.id !== id };
  }

  /**
   * Fetch a workspace by its id, or null.
   * @param {string} workspaceId
   * @returns {Promise<Object|null>}
   */
  async getWorkspace(workspaceId) {
    if (!workspaceId) return null;
    return this.collection.findOne({ _id: workspaceId });
  }

  /**
   * Fetch a workspace by its urlKey, or null.
   * @param {string} urlKey
   * @returns {Promise<Object|null>}
   */
  async getWorkspaceByUrlKey(urlKey) {
    if (!urlKey) return null;
    return this.collection.findOne({ urlKey });
  }

  /**
   * The urlKey's REGISTRY row (LIN-3700), or null: `{_id, id, urlKey, provider, ...}`. Read by `_id` = urlKey AND
   * `urlKey`, never by `urlKey` alone (LIN-4688): {@link getWorkspaceByUrlKey} is `findOne({ urlKey })` over a
   * collection that also holds durable workspace records (`_id` = workspace.id) carrying the same urlKey, and it
   * answers whichever row was written first, so a durable record's stale `provider` could come back (today only
   * `routes/test.js` writes durable records, so the risk is latent until LIN-1330's cutover). The `urlKey`
   * term keeps a urlKey that happens to equal another workspace's id (UUIDs pass `URL_KEY_REGEX`) off that record.
   * @param {string} urlKey
   * @returns {Promise<Object|null>}
   */
  async getRegistryEntry(urlKey) {
    if (typeof urlKey !== 'string' || !urlKey) return null;
    return this.collection.findOne({ _id: urlKey, urlKey });
  }

  /**
   * The REGISTRY rows (LIN-3700) of a set of workspace ids, keyed by id (LIN-4701: the restore,
   * lib/account-workspace-restore.js, names an account's workspaces from them). A registry row is the one whose `_id`
   * IS its urlKey, so a durable workspace record (`_id` = workspace.id) carrying the same `id` is skipped, as
   * {@link getRegistryEntry} skips it. When a urlKey was re-bound to a new id, the old id has no row here (the row
   * moved to the new id). Not indexed on `id`: the collection holds one row per workspace and the restore reads it at
   * most once a minute per session. Rethrows a store error: the caller decides what an unreadable registry means.
   * @param {string[]} ids
   * @returns {Promise<Map<string, {id: string, urlKey: string, provider: string}>>}
   */
  async getRegistryEntriesByIds(ids) {
    const wanted = [...new Set((ids || []).filter(id => typeof id === 'string' && id))];
    const out = new Map();
    if (!wanted.length) return out;
    const rows = await this.collection.find({ id: { $in: wanted } }).toArray();
    for (const row of rows) {
      if (!row || row._id !== row.urlKey || typeof row.urlKey !== 'string') continue;
      out.set(row.id, { id: row.id, urlKey: row.urlKey, provider: row.provider });
    }
    return out;
  }

  /**
   * LIN-4535 (P5, D5): the comment-ingest cutover, set once per workspace. Every workspace with none gets `at`; one that has
   * one keeps it, so a restart never moves the cutover. Returns how many workspaces were given one.
   * @param {Date} at
   * @returns {Promise<number>}
   */
  async setCommentCutoversIfAbsent(at) {
    const out = await this.collection.updateMany({ commentCutoverAt: { $exists: false } }, { $set: { commentCutoverAt: at } });
    return out?.modifiedCount ?? 0;
  }

  /**
   * Merge-update an existing durable workspace record. Identity fields
   * (`_id`, `createdAt`) are stripped from the patch before it reaches the
   * write — not just the returned object — so a caller can never hijack a
   * record's identity or backdate its creation via `updateWorkspace`.
   * @param {string} workspaceId
   * @param {Object} patch - Fields to merge over the existing document.
   * @returns {Promise<{ok: true, workspace: Object}|{ok: false, reason: string}>}
   */
  async updateWorkspace(workspaceId, patch = {}) {
    const existing = await this.getWorkspace(workspaceId);
    if (!existing) return { ok: false, reason: 'unknown-workspace' };

    // LIN-4661: a patch never writes a credential (same rule as createWorkspace),
    // whether as a field, a dotted key into one, or a binding's credentials.
    const { _id, createdAt, ...stripped } = withoutCredentials(patch);
    const safePatch = Object.fromEntries(Object.entries(stripped).filter(([key]) => !isCredentialPath(key)));
    const updatedAt = new Date();
    await this.collection.updateOne(
      { _id: workspaceId },
      { $set: { ...safePatch, updatedAt } }
    );

    // Re-read the persisted document rather than returning a JS-merged
    // reconstruction: for a dotted-path patch (e.g. {'prefs.theme': 'dark'}),
    // a naive `{...existing, ...safePatch}` merge produces a literal
    // "prefs.theme" key while Mongo's $set correctly nests it — the write
    // was always right, only the old return value lied (LIN-1337).
    return { ok: true, workspace: await this.getWorkspace(workspaceId) };
  }
}
