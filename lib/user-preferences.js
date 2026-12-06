// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * User preferences storage module.
 * Stores user preferences in MongoDB, keyed by account ID.
 * Supports both MongoDB (production) and MangoDB (file-based, development).
 *
 * Schema:
 * {
 *   _id: string,           // account ID (primary key)
 *   preferences: Object,   // User preferences object
 *   createdAt: Date,       // First created timestamp
 *   updatedAt: Date        // Last updated timestamp
 * }
 *
 * ## Ownership (LIN-1331, Phase E)
 *
 * Rule: a setting that follows the person wherever they go is **account-owned**
 * (belongs here); a setting shared by everyone in the workspace is
 * **workspace-owned** (belongs in workspace-preferences.js instead). This store
 * is the account-owned side of that boundary — every key below is here because
 * it follows the person, not the workspace.
 *
 * Per-setting classification:
 * - `openRouterApiKey` — **account-owned credential, workspace-consumed.**
 *   Credentials live with the account unless explicitly workspace-scoped; this
 *   one isn't. Written only by `routes/openrouter-auth.js`; resolved for
 *   proxy/agent calls via the account-keyed `getWorkspaceOpenRouterKey(store,
 *   creatorId=accountId)` (`lib/openrouter-key-resolver.js`), which enforces
 *   the Phase D quota-isolation invariant: the key must resolve strictly from
 *   the token creator's own account, so one user's proxy token can never
 *   consume another user's OpenRouter quota, and a keyless creator falls
 *   through to the shared free-tier key metered per-workspace — never to
 *   another account's personal key (pinned by `tests/unit/quota-isolation.test.js`).
 * - `openRouterDurableConsentAt` — **account-owned, sibling to
 *   `openRouterApiKey`** (LIN-2412). The opt-in bit that gates *unattended*
 *   use of the durable key (`lib/openrouter-key-resolver.js`'s
 *   `getUnattendedOpenRouterKey`) — the key itself is not the opt-in; a
 *   pre-existing connected user is not eligible for unattended use until this
 *   is set. Written by `routes/openrouter-auth.js`'s connect-flow consent beat
 *   and its `POST /auth/openrouter/consent` route for already-connected
 *   accounts; cleared alongside the key on disconnect (`clearOpenRouterApiKey`
 *   below clears both in the same read-merge write). Read fresh from this
 *   store on every use — by the unattended resolver and by the settings route
 *   — and deliberately **never** mirrored into `req.session` (the interactive
 *   `OAuth > env > free` chain must stay byte-identical for non-opt-in users).
 * - `theme` — account-owned; light/dark follows the person cross-device.
 * - `selectedTeamByWorkspace` — account-owned; a personal remembered team
 *   filter. Per-workspace *scoping* of the map key is not the same as
 *   workspace *ownership* of the setting.
 * - `selectedAssigneeByWorkspace` — account-owned (LIN-4643); a personal
 *   remembered assignee filter, sibling to `selectedTeamByWorkspace`: the choice
 *   as made (a display name, or `me`, resolved fresh on each load). It holds a
 *   person's name under a workspace key, so account erasure and the urlKey
 *   duplicate dry run list it (`PREFS_MAPS`, scripts/dry-run-urlkey-duplicates.mjs).
 * - `favoriteCustomPrompts` — account-owned; user-curated favourites.
 * - `recentCustomPrompts` — account-owned; personal rolling recents.
 * - `features` (this store's set) — account-owned, **per-user** flags. This is
 *   a deliberate, documented duality with the separate workspace `features`
 *   set in workspace-preferences.js (see `lib/feature-defaults.js:7-16`) — do
 *   **not** merge them; collapsing the two sets is LIN-282's job, not this
 *   store's.
 * - `northStarByWorkspace` — account-owned **as-built** (personal,
 *   session-mirrored). Open question, not decided here: whether product wants
 *   one shared workspace-level goal instead.
 * - `northStarDocVersionByWorkspace` — account-owned, sibling map to
 *   `northStarByWorkspace` (LIN-2254). `null` for every workspace whose pasted
 *   value doesn't match `docs/north-star.md`'s normalised whitespace form at
 *   paste time (CRLF folded to LF, trailing whitespace/blank lines stripped —
 *   LIN-2838); only a genuinely doc-sourced paste carries a stamp.
 *
 * The two filter maps are written one key at a time (`$set`/`$unset` on
 * `preferences.<map>.<urlKey>`, LIN-4643), not read-merge-write: one page load
 * can persist both filters, and two whole-document writes that overlap lose
 * one. Every other setter here is still read-merge-write.
 */

import { validateWorkspaceUrlKey } from './workspace-lookup.js';
import { openCredential, sealIfPresent } from './credential-envelope.js';
import { isProduction } from './deployment-mode.js';

/**
 * `openRouterApiKey` is stored only as a credential envelope (LIN-1522,
 * LIN-4661; lib/credential-envelope.js), bound to this collection, the
 * account's `_id` and this field. The store opens it on every read and seals it
 * on every write, so the whole-document read-merge-write setters keep working
 * on plaintext in memory. A stored key that does not open (plaintext written
 * before LIN-4661, or another key's envelope) reads as absent: never returned,
 * so never sent to OpenRouter. The dotted-path map writes
 * (`setWorkspaceMapEntry`) never touch it.
 */
export const USER_PREFERENCES_COLLECTION = 'user-preferences';
export const OPENROUTER_KEY_FIELD = 'preferences.openRouterApiKey';
export const OPENROUTER_CONSENT_FIELD = 'preferences.openRouterDurableConsentAt';

function openRouterKeyWhere(accountId) {
  return { collection: USER_PREFERENCES_COLLECTION, id: accountId, field: OPENROUTER_KEY_FIELD };
}

/** The stored preferences as callers see them: the OpenRouter key opened, or absent. */
function openPreferences(accountId, stored) {
  if (!stored || !('openRouterApiKey' in stored)) return stored || {};
  const { openRouterApiKey, ...rest } = stored;
  const opened = openCredential(openRouterApiKey, openRouterKeyWhere(accountId));
  return opened === null ? rest : { ...rest, openRouterApiKey: opened };
}

/**
 * Cap on the durable favourite-custom-prompts list per {user, workspace}
 * (LIN-1011). Favourites are curated so this is unlikely to bite, but the cap
 * bounds the preferences document (Mongo 16MB) the same way MAX_RECENT_PROMPTS
 * bounds recents. Higher than the recents cap (10) because favourites are kept.
 */
export const MAX_FAVORITE_PROMPTS = 25;

/**
 * Longest assignee choice the store keeps (LIN-4643). A display name is far
 * shorter; the bound only keeps a hand-typed `?assignee=` from growing the
 * preferences document, as MAX_FAVORITE_PROMPTS bounds favourites.
 */
export const MAX_ASSIGNEE_CHOICE_LENGTH = 200;

/**
 * Whether an assignee choice clears the remembered one (LIN-4643): absent,
 * `all`, or blank. These all mean "unfiltered", so nothing is remembered.
 *
 * @param {*} choice
 * @returns {boolean}
 */
export function clearsAssigneeChoice(choice) {
  return choice === null || choice === undefined || choice === 'all' ||
    (typeof choice === 'string' && choice.trim() === '');
}

/**
 * Whether an assignee choice may be remembered (LIN-4643): a string, not
 * blank, at most MAX_ASSIGNEE_CHOICE_LENGTH long. A repeated
 * `?assignee=a&assignee=b` arrives as an array and is never stored.
 *
 * @param {*} choice
 * @returns {boolean}
 */
export function isPersistableAssigneeChoice(choice) {
  return typeof choice === 'string' && !clearsAssigneeChoice(choice) && choice.length <= MAX_ASSIGNEE_CHOICE_LENGTH;
}

/**
 * User preferences store for persisting cross-device preferences.
 * Works with both MongoDB and MangoDB (file-based MongoDB-like storage).
 */
export class UserPreferencesStore {
  /**
   * Creates a new user preferences store instance.
   *
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection for storing preferences
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /**
   * Retrieves user preferences by account ID.
   * Returns an empty object if no preferences exist for the user.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<Object>} User preferences object (empty if not found)
   */
  async getUserPreferences(accountId) {
    if (!accountId) {
      console.warn('getUserPreferences called without accountId');
      return {};
    }

    try {
      const doc = await this.collection.findOne({ _id: accountId });
      return openPreferences(accountId, doc?.preferences);
    } catch (err) {
      console.error('Error fetching user preferences:', err);
      return {};
    }
  }

  /**
   * Saves user preferences for a account ID.
   * Uses upsert to create new document or update existing one.
   * Automatically manages createdAt and updatedAt timestamps.
   *
   * @param {string} accountId - The account ID
   * @param {Object} preferences - Preferences object to save
   * @returns {Promise<boolean>} True if save succeeded, false otherwise
   */
  async saveUserPreferences(accountId, preferences) {
    if (!accountId) {
      console.warn('saveUserPreferences called without accountId');
      return false;
    }

    try {
      const now = new Date();
      // LIN-4661: the key is sealed on a copy; the caller's object is never changed.
      const stored = preferences && preferences.openRouterApiKey !== undefined && preferences.openRouterApiKey !== null
        ? { ...preferences, openRouterApiKey: sealIfPresent(preferences.openRouterApiKey, openRouterKeyWhere(accountId)) }
        : preferences;
      await this.collection.updateOne(
        { _id: accountId },
        {
          $set: {
            preferences: stored,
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
      console.error('Error saving user preferences:', err);
      return false;
    }
  }

  /**
   * Reads the durable OpenRouter API key for an account.
   *
   * This is the single source of truth for a user's OpenRouter connection
   * (LIN-498). The session field `openRouterApiKey` is only a request-scoped
   * mirror, rehydrated from here after `session.regenerate()`; the proxy path
   * reads here directly instead of scanning sessions.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<string|null>} The stored key, or null if not connected
   */
  async getOpenRouterApiKey(accountId) {
    const prefs = await this.getUserPreferences(accountId);
    return prefs.openRouterApiKey || null;
  }

  /**
   * Persists a user's OpenRouter API key durably (read-merge — preserves the
   * rest of the preferences object, which saveUserPreferences replaces wholesale).
   *
   * @param {string} accountId - The account ID
   * @param {string} apiKey - The OpenRouter API key to store
   * @returns {Promise<boolean>} True if save succeeded
   */
  async setOpenRouterApiKey(accountId, apiKey) {
    if (!accountId) {
      console.warn('setOpenRouterApiKey called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    return this.saveUserPreferences(accountId, { ...existing, openRouterApiKey: apiKey });
  }

  /**
   * Removes a user's stored OpenRouter API key AND its durable consent flag
   * (read-merge — leaves all other preferences intact), in the same write.
   * Mirrors the session disconnect. Consent has no meaning without a key, so
   * disconnect clears both together rather than leaving a stale consent
   * timestamp a later re-connect would silently inherit.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<boolean>} True if save succeeded
   */
  async clearOpenRouterApiKey(accountId) {
    if (!accountId) {
      console.warn('clearOpenRouterApiKey called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    // LIN-4661: a stored key that does not open reads as absent, but it is still
    // stored; disconnect removes it all the same, so presence is read raw.
    const storedKey = await this._hasStoredOpenRouterKey(accountId);
    if (!storedKey && !('openRouterApiKey' in existing) && !('openRouterDurableConsentAt' in existing)) return true;
    const { openRouterApiKey, openRouterDurableConsentAt, ...rest } = existing;
    return this.saveUserPreferences(accountId, rest);
  }

  /** Is any `openRouterApiKey` stored for the account, whether or not it opens? Presence only, never the value. */
  async _hasStoredOpenRouterKey(accountId) {
    try {
      const doc = await this.collection.findOne({ _id: accountId });
      return !!doc?.preferences && 'openRouterApiKey' in doc.preferences;
    } catch {
      return false;
    }
  }

  /**
   * Reads the durable unattended-use consent timestamp for an account
   * (LIN-2412). `null` means the account has never granted it — read fresh
   * from here on every use, never from `req.session`.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<string|null>} ISO-8601 timestamp of consent, or null
   */
  async getOpenRouterConsent(accountId) {
    const prefs = await this.getUserPreferences(accountId);
    return prefs.openRouterDurableConsentAt || null;
  }

  /**
   * Records durable unattended-use consent for an account (read-merge —
   * preserves the rest of the preferences object). Idempotent: re-granting
   * simply refreshes the timestamp.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<boolean>} True if save succeeded
   */
  async setOpenRouterConsent(accountId) {
    if (!accountId) {
      console.warn('setOpenRouterConsent called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    return this.saveUserPreferences(accountId, { ...existing, openRouterDurableConsentAt: new Date().toISOString() });
  }

  /**
   * Clears the durable unattended-use consent without touching the OpenRouter
   * key (LIN-3846). Until now the only way to withdraw consent was to
   * disconnect, which also deleted the key (`clearOpenRouterApiKey`). Read-merge,
   * idempotent: clearing when nothing is granted is a no-op that reports true.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<boolean>} True if the account now has no consent recorded
   */
  async clearOpenRouterConsent(accountId) {
    if (!accountId) {
      console.warn('clearOpenRouterConsent called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    if (!('openRouterDurableConsentAt' in existing)) return true;
    const { openRouterDurableConsentAt, ...rest } = existing;
    return this.saveUserPreferences(accountId, rest);
  }

  /**
   * Reads the remembered team selection for a given workspace (LIN-727).
   *
   * Team selection is driven by the `?team=<uuid>` query param; when that param
   * is absent the main route falls back to this per-`{user, workspace}` value so
   * leaving a workspace and returning preserves the prior filter. Returns null
   * when nothing is remembered (which the route treats as the "all teams" default).
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @returns {Promise<string|null>} The remembered team ID, or null
   */
  async getSelectedTeam(accountId, workspaceKey) {
    if (!accountId || !workspaceKey) return null;
    const prefs = await this.getUserPreferences(accountId);
    return prefs.selectedTeamByWorkspace?.[workspaceKey] || null;
  }

  /**
   * Persists the remembered team selection for a given workspace (LIN-727).
   *
   * Writes only this workspace's entry (LIN-4643, setWorkspaceMapEntry), so the
   * rest of the preferences object survives and an overlapping write of another
   * key is not lost. A null/empty teamId clears the entry — this is how an
   * explicit "all teams" selection is recorded (no specific team to remember).
   * A workspaceKey that is not a valid urlKey is refused (false).
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @param {string|null} teamId - The team ID to remember, or null to clear
   * @returns {Promise<boolean>} True if save succeeded
   */
  async setSelectedTeam(accountId, workspaceKey, teamId) {
    return this.setWorkspaceMapEntry(accountId, 'selectedTeamByWorkspace', workspaceKey, teamId || null);
  }

  /**
   * Reads the remembered assignee choice for a given workspace (LIN-4643): a
   * display name, or `me`. Null when nothing is remembered (unfiltered).
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @returns {Promise<string|null>} The remembered choice, or null
   */
  async getSelectedAssignee(accountId, workspaceKey) {
    if (!accountId || !workspaceKey) return null;
    const prefs = await this.getUserPreferences(accountId);
    const choice = prefs.selectedAssigneeByWorkspace?.[workspaceKey];
    return isPersistableAssigneeChoice(choice) ? choice : null;
  }

  /**
   * Persists the remembered assignee choice for a given workspace (LIN-4643).
   * `all`, blank or null clears the entry; a choice that is not persistable
   * (not a string, too long) writes nothing and returns false.
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @param {string|null} choice - A display name, `me`, or a clearing value
   * @returns {Promise<boolean>} True if the store now holds this choice
   */
  async setSelectedAssignee(accountId, workspaceKey, choice) {
    if (clearsAssigneeChoice(choice)) {
      return this.setWorkspaceMapEntry(accountId, 'selectedAssigneeByWorkspace', workspaceKey, null);
    }
    if (!isPersistableAssigneeChoice(choice)) return false;
    return this.setWorkspaceMapEntry(accountId, 'selectedAssigneeByWorkspace', workspaceKey, choice);
  }

  /**
   * Writes one entry of a per-workspace preferences map, and nothing else
   * (LIN-4643): `$set` (or `$unset` for null) on `preferences.<map>.<urlKey>`.
   * Unlike read-merge-write, two of these for one account that overlap both
   * land, which matters because a page load can persist the team and the
   * assignee filter at once.
   *
   * The urlKey becomes part of a dotted update path, so a key with `.` or `$`
   * would address another field: any key that is not a valid workspace urlKey
   * is refused (false, nothing written).
   *
   * @param {string} accountId - The account ID
   * @param {string} mapName - The preferences map, e.g. `selectedTeamByWorkspace`
   * @param {string} workspaceKey - The workspace urlKey
   * @param {string|null} value - The value to keep, or null to remove the entry
   * @returns {Promise<boolean>} True if the write succeeded
   */
  async setWorkspaceMapEntry(accountId, mapName, workspaceKey, value) {
    if (!accountId || !validateWorkspaceUrlKey(workspaceKey)) return false;
    const path = `preferences.${mapName}.${workspaceKey}`;
    const now = new Date();
    try {
      if (value === null) {
        // No upsert: clearing an entry of an account with no document has nothing to remove.
        await this.collection.updateOne({ _id: accountId }, { $unset: { [path]: '' }, $set: { updatedAt: now } });
      } else {
        await this.collection.updateOne(
          { _id: accountId },
          { $set: { [path]: value, updatedAt: now }, $setOnInsert: { createdAt: now } },
          { upsert: true }
        );
      }
      return true;
    } catch (err) {
      console.error(`Error saving ${mapName}:`, err);
      return false;
    }
  }

  /**
   * Reads the durable favourite custom prompts for a given workspace (LIN-1011).
   *
   * Favourites are a user-curated list of prompt strings that — unlike the
   * rolling, capped `recentCustomPrompts` window — never roll off. Same
   * per-`{user, workspace}` map shape as `recentCustomPrompts` /
   * `selectedTeamByWorkspace`; identity is the exact (trimmed) string, so a
   * favourite stays in sync by value with its recent counterpart.
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @returns {Promise<string[]>} The favourite prompt strings, most-recent-first
   */
  async getFavoritePrompts(accountId, workspaceKey) {
    if (!accountId || !workspaceKey) return [];
    const prefs = await this.getUserPreferences(accountId);
    return prefs.favoriteCustomPrompts?.[workspaceKey] || [];
  }

  /**
   * Adds a favourite custom prompt for a given workspace (LIN-1011).
   *
   * Read-merges so the rest of the preferences object survives
   * (saveUserPreferences replaces wholesale). Deduplicates on the exact string
   * (remove existing match, prepend), then caps at MAX_FAVORITE_PROMPTS —
   * matching the recents cap semantics (adding past the cap silently drops the
   * oldest, never errors). Callers own trimming/validation, mirroring the
   * recents POST endpoint.
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @param {string} prompt - The prompt string to favourite
   * @returns {Promise<string[]>} The updated favourites list
   */
  async addFavoritePrompt(accountId, workspaceKey, prompt) {
    if (!accountId || !workspaceKey) return [];
    const existing = await this.getUserPreferences(accountId);
    const byWorkspace = { ...(existing.favoriteCustomPrompts || {}) };
    let list = (byWorkspace[workspaceKey] || []).filter(p => p !== prompt);
    list.unshift(prompt);
    list = list.slice(0, MAX_FAVORITE_PROMPTS);
    byWorkspace[workspaceKey] = list;
    await this.saveUserPreferences(accountId, { ...existing, favoriteCustomPrompts: byWorkspace });
    return list;
  }

  /**
   * Removes a favourite custom prompt for a given workspace (LIN-1011).
   *
   * Read-merges (as above); filters the exact string out. Un-star is the one
   * path recents has no equivalent of. Returns the updated list.
   *
   * @param {string} accountId - The account ID
   * @param {string} workspaceKey - The workspace urlKey
   * @param {string} prompt - The prompt string to un-favourite
   * @returns {Promise<string[]>} The updated favourites list
   */
  async removeFavoritePrompt(accountId, workspaceKey, prompt) {
    if (!accountId || !workspaceKey) return [];
    const existing = await this.getUserPreferences(accountId);
    const byWorkspace = { ...(existing.favoriteCustomPrompts || {}) };
    const list = (byWorkspace[workspaceKey] || []).filter(p => p !== prompt);
    byWorkspace[workspaceKey] = list;
    await this.saveUserPreferences(accountId, { ...existing, favoriteCustomPrompts: byWorkspace });
    return list;
  }

  /**
   * Reads the durable proxy-default preference for an account (LIN-2944 P3,
   * addendum 15). Top-level `prefs.proxyDefault` — deliberately NOT nested under
   * `prefs.features` (the per-user flag map). Unset means ON: a new/legacy
   * account has the +proxy toggle active by default.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<boolean>} True unless explicitly stored false
   */
  async getProxyDefault(accountId) {
    const prefs = await this.getUserPreferences(accountId);
    return prefs.proxyDefault !== false;
  }

  /**
   * Persists the durable proxy-default preference for an account (LIN-2944 P3,
   * addendum 15). Read-merge so the rest of the preferences object survives
   * (`saveUserPreferences` replaces wholesale). Stored top-level.
   *
   * @param {string} accountId - The account ID
   * @param {boolean} value - True (active by default) or false
   * @returns {Promise<boolean>} True if save succeeded
   */
  async setProxyDefault(accountId, value) {
    if (!accountId) {
      console.warn('setProxyDefault called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    return this.saveUserPreferences(accountId, { ...existing, proxyDefault: value === true });
  }

  /**
   * LIN-3833: whether this account dismissed the copy-first card on Home ("Got it"), for good. Top-level
   * `prefs.copyFirstCardDismissed`, read-merged like proxyDefault. Unset means not dismissed.
   *
   * @param {string} accountId
   * @returns {Promise<boolean>}
   */
  async getCopyFirstCardDismissed(accountId) {
    const prefs = await this.getUserPreferences(accountId);
    return prefs.copyFirstCardDismissed === true;
  }

  /**
   * @param {string} accountId
   * @param {boolean} value - true once dismissed
   * @returns {Promise<boolean>}
   */
  async setCopyFirstCardDismissed(accountId, value) {
    if (!accountId) {
      console.warn('setCopyFirstCardDismissed called without accountId');
      return false;
    }
    const existing = await this.getUserPreferences(accountId);
    return this.saveUserPreferences(accountId, { ...existing, copyFirstCardDismissed: value === true });
  }

  /**
   * Deletes user preferences for a account ID.
   * Used when a user wants to reset their preferences.
   *
   * @param {string} accountId - The account ID
   * @returns {Promise<boolean>} True if delete succeeded, false otherwise
   */
  async deleteUserPreferences(accountId) {
    if (!accountId) {
      console.warn('deleteUserPreferences called without accountId');
      return false;
    }

    try {
      await this.collection.deleteOne({ _id: accountId });
      return true;
    } catch (err) {
      console.error('Error deleting user preferences:', err);
      return false;
    }
  }
}

/**
 * Rehydrates session fields from durable user preferences after a Linear
 * `session.regenerate()` (LIN-498). Regeneration wipes the session, so every
 * preference that session readers depend on must be re-applied from the durable
 * store here. Centralising this restore mapping keeps the set of rehydrated
 * fields in one place so an addition (like `openRouterApiKey`) can't be
 * forgotten on the auth callback path again.
 *
 * Deliberately does NOT rehydrate `openRouterDurableConsentAt` (LIN-2412):
 * consent is read fresh from the store by its two consumers (the unattended
 * resolver and the settings route) on every use, never mirrored into
 * `req.session` — this is part of what keeps the interactive chain
 * byte-identical for non-opt-in users.
 *
 * Pure and side-effect-free beyond mutating `session`; safe to unit-test.
 *
 * @param {Object} session - The (regenerated) Express session to populate
 * @param {Object} prefs - Durable preferences from getUserPreferences()
 */
export function applyUserPreferencesToSession(session, prefs) {
  if (!session || !prefs) return;
  if (prefs.features) session.features = prefs.features;
  if (prefs.northStarByWorkspace) session.northStarByWorkspace = prefs.northStarByWorkspace;
  if (prefs.openRouterApiKey) session.openRouterApiKey = prefs.openRouterApiKey;
  // LIN-785: the durable light/dark theme preference. Rehydrated into the session
  // so a returning/cross-device user's choice is known server-side and can seed
  // the pre-paint `theme` cookie at login (see the auth callback).
  if (prefs.theme) session.theme = prefs.theme;
  // LIN-2944 P3 (addendum 15): the durable proxy-default preference, top-level.
  // Unset means ON (addendum 16) — a session with no key (pre-deploy, or a local
  // workspace that never ran a login rehydrate) still emits `data-proxy-active`.
  session.proxyDefault = prefs.proxyDefault !== false;
  // LIN-3833: the copy-first card on Home is dismissed for good once "Got it" is pressed.
  session.copyFirstCardDismissed = prefs.copyFirstCardDismissed === true;
}

/** Persisted theme cookie lifetime — a year, so the choice outlives the session. */
export const THEME_COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * The accepted theme values. The single source of truth shared by the route
 * validator and any other theme writer, so an added theme can't be validated in
 * one place and dropped in another.
 */
export const VALID_THEMES = ['light', 'dark'];

/**
 * Writes the pre-paint `theme` cookie (LIN-785).
 *
 * Deliberately NOT httpOnly: the shared shell's pre-paint script reads it via
 * `document.cookie` to apply `theme-dark` before first paint. `sameSite: 'lax'`
 * + `secure` in production match the session-cookie posture. Centralised here so
 * the route and the login-seed path can't drift on the cookie's contract.
 *
 * @param {Object} res - Express response
 * @param {string} theme - One of VALID_THEMES
 */
export function setThemeCookie(res, theme) {
  res.cookie('theme', theme, {
    maxAge: THEME_COOKIE_MAX_AGE_MS,
    httpOnly: false,
    sameSite: 'lax',
    secure: isProduction(process.env),
    path: '/'
  });
}
