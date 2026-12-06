// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The account owns the workspace list; a session's list is rebuilt from it (LIN-4701, D1-D3 and D10 of plan-38a81de8,
 * piece 2 of LIN-4652).
 *
 * Before this, a person's workspaces lived only in the browser's session: an email sign-in on a new device copied the
 * old session's (empty) list and landed on an empty account page. The account already records what it holds, as
 * account-workspace edges (lib/account-workspace-store.js); this module reads them back into a session.
 *
 * ## What "the account's workspace" is
 *
 * A workspace is restored when the person's merge group (`resolveAccountGroup`, lib/account-group.js) holds a LIVE
 * edge for it (no `removedAt`: the person did not remove it, LIN-4700) AND there is a way to open it:
 *   - a Connection, owned by an account in the group, whose `referents` name the workspace's urlKey (Linear, Jira,
 *     GitHub). The restored entry is the connection-backed shape the app already uses (`id, name,
 *     urlKey, provider, bindings[{provider, scope, connectionId}], activeBinding`) and carries no credential: the
 *     hydration middleware (`hydrateSession`, lib/connection-credential.js) resolves the token per request and
 *     authorizes a merged account's Connection by its canonical owner;
 *   - or, for a local workspace, its registry row (the urlKey is its own store partition, so the edge plus the row is
 *     all it takes).
 * Name, urlKey and provider come from the urlKey registry (`getRegistryEntriesByIds`, lib/workspace-store.js); the
 * registry holds no name, so the display name is the urlKey.
 *
 * Connections are read for every account in the group, not the canonical one only: a merge leaves the merged
 * account's live Connections under that account's `_id` prefix (`createAccountReferentReader`).
 *
 * A live edge with nothing to open it with (a definitive revocation released the Connection, a workspace from before
 * Connections, a registry gap, a provider Harbour no longer registers (LIN-4696): `isRegisteredProvider`) is a
 * Reconnect line on the account page, never a session entry. So is a workspace on
 * the session's lost list (`lostWorkspaces`, lib/workspace.js): a credential that failed while its Connection stayed,
 * which restoring would only drop again (D2 outcome 3, finding-26730a2e).
 *
 * ## When it runs (D3)
 *
 * At the email sign-in confirm (routes/email-auth.js), after an account merge confirm (routes/account-merge.js), and
 * on a signed-in page navigation (`isPageNavigation`, lib/session-codec.js: a GET accepting HTML, outside `/api/`; LIN-4759)
 * whose session has not been reconciled in the last minute (`reconcileMiddleware`; the stamp is
 * `WORKSPACE_RECONCILE_STAMP`, lib/session-codec.js). Both ways, for the entries it can vouch for:
 *   - it adds each restorable workspace the session lacks (matched by id or urlKey), never one on the lost list;
 *   - it drops a session entry the account can rebuild (connection-backed or local: not `countsAgainstCap`) whose
 *     edges in the group are all marked removed, so a removal on the laptop reaches the phone. An entry with no edge
 *     at all is never dropped: some sessions (a legacy sign-in, a test seam) hold a working workspace with none, so
 *     "no edge" is not "removed";
 *   - then (LIN-4758) it binds the viewer to each workspace the session still holds that has NO edge document of any
 *     kind, anyone's, edges marked removed included (`listWorkspacesWithNoEdge`, the store's first-edge rule), through
 *     `bindAccountToWorkspace`: the viewer is its first binder and so its owner, as at sign-in. A workspace that has
 *     edges, none of them the owner (one whose owner erased their account, or a crash-gap one from before LIN-4758),
 *     is never bound or given an owner here: edges alone can't tell those two apart, so an owner is recorded only at
 *     a first bind. Every entry with an id counts (a legacy one too: an edge carries no credential, so binding takes
 *     nothing from the session). Each bind records the registry row beside it (`recordWorkspace`, LIN-3700). A failed
 *     read or bind is logged and skipped. One count line, `healed=N`, when there was any such workspace;
 *   - a session-only legacy entry (its own credential, `countsAgainstCap`) is never touched: the account cannot judge it.
 *   - (LIN-4759) it takes off the lost list an entry whose workspace the group has since removed, and writes the
 *     Reconnect lines it read (live edges nothing opens, less any the session holds) onto the session
 *     (`RECONNECT_LINES_FIELD`, lib/session-codec.js), replacing the last list, for the workspace menu: a page draws
 *     them from the session, never from a read of its own. An unreadable account changes neither.
 *
 * ## A signed-in account with no workspaces stays signed in (D10)
 *
 * `accountKeepsSessionWithoutWorkspaces`: an account with an email identity keeps its session when its last workspace
 * goes (the remove route, `ensureValidToken`'s and `handleWorkspaceRemoval`'s emptied-list arms in server.js) and
 * lands on `/account`. Without one (local-only, legacy, PAT) each of those behaves exactly as before. Settings ›
 * Sources' ask reads the same answer, so "you are signed out too" stays true (`removingEndsSession`, lib/workspace.js).
 *
 * Store-free: every store and the Connection reader are injected (server.js builds the one production instance), so
 * the connection-access guard's allow-lists stay as they are.
 */
import { resolveAccountGroup } from './account-group.js';
import { workspaceLabel } from './workspace-lookup.js';
import { upsertWorkspace, removeWorkspace, linkProvider, countsAgainstCap, lostWorkspaces, clearLostWorkspace, normalizeProviderName, LOST_WORKSPACES_MAX } from './workspace.js';
import { workspaceReconcileDue, stampWorkspaceReconcile, isPageNavigation, ACCOUNT_EMAIL_FIELD, writeReconnectLines } from './session-codec.js';
import { isRegisteredProvider as registryHasProvider } from './providers/registry.js';
import { recordWorkspace } from './workspace-registry.js';

/**
 * D10, the rule: an account with an email identity stays signed in with no workspaces. The one spelling of it, for a
 * caller that already holds the account's emails (Settings' remove ask, lib/render-settings.js).
 * @param {string[]|null|undefined} emails - the account's email identities (`listEmailIdentities`)
 * @returns {boolean}
 */
export function emailsKeepSession(emails) {
  return Array.isArray(emails) && emails.length > 0;
}

/**
 * D10: does this account stay signed in with no workspaces? {@link emailsKeepSession} over its email identities (read
 * across its merge chain, `listEmailIdentities`). Never throws: a failed read answers false, today's behaviour (the
 * session ends).
 * @param {import('./account-store.js').AccountStore} accountStore
 * @param {string|null|undefined} accountId
 * @returns {Promise<boolean>}
 */
export async function accountKeepsSessionWithoutWorkspaces(accountStore, accountId) {
  if (!accountId || typeof accountStore?.listEmailIdentities !== 'function') return false;
  try {
    return emailsKeepSession(await accountStore.listEmailIdentities(accountId));
  } catch (err) {
    console.error('[account-workspace-restore] email identity read failed:', err?.name || 'Error');
    return false;
  }
}

/**
 * The account page's view of the session's workspaces: where you are, and the Reconnect lines (live edges with
 * nothing to open them with, and the session's lost list), none of which the session already holds. Pure: `read` is
 * `readAccountWorkspaces`'s answer, or `{ ok: false }` when there is none (then only the lost list is shown). The one
 * home of the view: `accountPageView` and routes/email-auth.js (a router built with no restore) both use it.
 * @param {Object} session
 * @param {{ok: boolean, reconnect?: Object[], removedIds?: Set<string>}} read
 * @returns {{workspaces: Object[], activeWorkspaceId: string|null, reconnect: Array<{workspaceId: string|null, urlKey: string|null, provider: string|null, name: string|null}>}}
 */
export function accountPageViewOf(session, read = { ok: false }) {
  const workspaces = (Array.isArray(session?.workspaces) ? session.workspaces : []).filter(w => w?.urlKey);
  const reconnect = [];
  const add = (line) => {
    if (holds(workspaces, { id: line.workspaceId, urlKey: line.urlKey })) return;
    if (reconnect.some(r => (line.workspaceId && r.workspaceId === line.workspaceId) || (line.urlKey && r.urlKey === line.urlKey))) return;
    reconnect.push(line);
  };
  for (const entry of lostWorkspaces(session)) {
    // Removed since (here by Dismiss, or on another device): not the person's to reconnect any more.
    if (read?.ok && entry.id && read.removedIds.has(entry.id)) continue;
    add({ workspaceId: entry.id || null, urlKey: entry.urlKey, provider: entry.provider || null, name: workspaceLabel(entry) });
  }
  if (read?.ok) {
    for (const line of read.reconnect) add({ ...line, name: line.urlKey });
    // A restorable workspace the session does not hold is on the lost list (shown above) or will be added by the
    // next reconcile; it is not a Reconnect line.
  }
  const active = workspaces.find(w => w.id === session?.activeWorkspaceId) || workspaces[0] || null;
  return { workspaces, activeWorkspaceId: active?.id || null, reconnect };
}

/** A restored local workspace: the same shape the local create route builds (token === partition, never expiring). */
function localEntry({ id, urlKey }, addedAt) {
  const workspace = { id, name: urlKey, urlKey, addedAt };
  linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
  return workspace;
}

/** A restored connection-backed workspace: bindings only, the active one marked; no credential anywhere. */
function connectionEntry({ id, urlKey, provider }, bindings, addedAt) {
  const active = bindings.find(b => normalizeProviderName(b.provider) === normalizeProviderName(provider)) || bindings[0];
  return {
    id,
    name: urlKey,
    urlKey,
    provider: active.provider,
    bindings: bindings.map(b => ({ provider: b.provider, scope: b.scope, connectionId: b.connectionId })),
    activeBinding: { provider: active.provider, scope: active.scope },
    addedAt,
  };
}

/** Is this workspace (by id or urlKey) already in the list? */
function holds(list, { id, urlKey }) {
  return list.some(w => w && ((id && w.id === id) || (urlKey && w.urlKey === urlKey)));
}

/**
 * @param {Object} deps
 * @param {import('./account-store.js').AccountStore} deps.accountStore
 * @param {import('./account-workspace-store.js').AccountWorkspaceStore} deps.accountWorkspaceStore
 * @param {import('./workspace-store.js').WorkspaceStore} deps.workspaceStore - the urlKey registry
 * @param {Function} deps.readAccountReferents - `createAccountReferentReader(...)` (lib/connection-credential.js)
 * @param {() => number} [deps.now]
 * @param {{error: Function, info?: Function}} [deps.logger]
 */
export function createWorkspaceRestore({ accountStore, accountWorkspaceStore, workspaceStore, readAccountReferents, now = Date.now, logger = console, isRegisteredProvider = registryHasProvider } = {}) {
  /**
   * What the account holds, read across its merge group. Never throws: `{ok: false}` when a store read failed, and
   * then the caller changes nothing (an unreadable store is not "holds nothing").
   * @param {string} accountId - as written in the session
   * @returns {Promise<{ok: true, restorable: Object[], reconnect: Array<{workspaceId: string, urlKey: string|null, provider: string|null}>, liveIds: Set<string>, removedIds: Set<string>}|{ok: false}>}
   */
  async function readAccountWorkspaces(accountId) {
    if (!accountId || !accountWorkspaceStore || !workspaceStore || typeof readAccountReferents !== 'function') return { ok: false };
    try {
      const accountIds = await resolveAccountGroup(accountStore, accountId);
      const edges = await accountWorkspaceStore.listEdgesForAccounts(accountIds);
      const liveIds = new Set();
      const markedIds = new Set();
      for (const edge of edges) (edge.removedAt ? markedIds : liveIds).add(edge.workspaceId);
      // A workspace is removed only when every edge the group holds for it is marked: a re-add by any account in the
      // group (bindAccountToWorkspace clears that account's mark) makes it live again.
      const removedIds = new Set([...markedIds].filter(id => !liveIds.has(id)));

      const registry = await workspaceStore.getRegistryEntriesByIds([...liveIds]);
      const connections = await readAccountReferents({ accountIds, ownerAccountId: accountId });
      const bindingsByUrlKey = new Map();
      for (const connection of connections) {
        for (const referent of connection.referents) {
          // LIN-4696: a referent naming a provider Harbour no longer registers opens nothing.
          if (!isRegisteredProvider(referent.provider)) continue;
          const list = bindingsByUrlKey.get(referent.urlKey) || [];
          if (!list.some(b => b.provider === referent.provider && b.scope === referent.scope)) {
            list.push({ provider: referent.provider, scope: referent.scope, connectionId: connection.connectionId });
          }
          bindingsByUrlKey.set(referent.urlKey, list);
        }
      }

      const addedAt = now();
      const restorable = [];
      const reconnect = [];
      for (const workspaceId of liveIds) {
        const row = registry.get(workspaceId);
        if (!row) {
          reconnect.push({ workspaceId, urlKey: null, provider: null });
          continue;
        }
        if (row.provider === 'local') {
          restorable.push(localEntry(row, addedAt));
          continue;
        }
        // LIN-4696: a row naming a provider Harbour no longer registers (a removed provider's leftover) never opens:
        // a Reconnect line the person can Dismiss, never a session entry. A row with no provider is legacy Linear.
        if (row.provider && !isRegisteredProvider(row.provider)) {
          reconnect.push({ workspaceId, urlKey: row.urlKey, provider: row.provider });
          continue;
        }
        const bindings = bindingsByUrlKey.get(row.urlKey);
        if (bindings?.length) restorable.push(connectionEntry(row, bindings, addedAt));
        else reconnect.push({ workspaceId, urlKey: row.urlKey, provider: row.provider });
      }
      return { ok: true, restorable, reconnect, liveIds, removedIds };
    } catch (err) {
      logger.error(`[account-workspace-restore] could not read the account's workspaces: ${err?.name || 'Error'}`);
      return { ok: false };
    }
  }

  /**
   * Refresh the band's email from the account. The session keeps the address it signed in with (the email confirm
   * writes it) while the account still has it; otherwise the account's first email identity; none, it is cleared.
   * Never throws.
   */
  async function refreshAccountEmail(session) {
    try {
      const emails = typeof accountStore?.listEmailIdentities === 'function'
        ? await accountStore.listEmailIdentities(session.accountId)
        : [];
      if (emails.includes(session[ACCOUNT_EMAIL_FIELD])) return;
      if (emails.length) session[ACCOUNT_EMAIL_FIELD] = emails[0];
      else delete session[ACCOUNT_EMAIL_FIELD];
    } catch {
      /* the band keeps what it had */
    }
  }

  /**
   * Reconcile the session's workspace list with its account (see the file header), and stamp it.
   * @param {Object} session - req.session
   * @returns {Promise<{ok: boolean, added: string[], dropped: string[], healed?: string[], read?: Object}>} the urlKeys added and dropped, and the workspace ids bound (LIN-4758)
   */
  async function reconcile(session) {
    const result = { ok: false, added: [], dropped: [] };
    if (!session?.accountId) return result;
    const held = Array.isArray(session.workspaces) ? session.workspaces : [];
    // A personal-token session is a single-operator dev mode (lib/pat-session.js), not an account's list.
    if (held.length > 0 && held.every(w => w?.isPAT)) return result;
    stampWorkspaceReconcile(session, now());
    await refreshAccountEmail(session);

    const read = await readAccountWorkspaces(session.accountId);
    if (!read.ok) return result;

    for (const workspace of [...held]) {
      if (!workspace || countsAgainstCap(workspace)) continue;
      if (!read.removedIds.has(workspace.id)) continue;
      // Removed on another device (the edge mark, LIN-4700): its credential was already released there.
      removeWorkspace(session, workspace.id, 'removed');
      result.dropped.push(workspace.urlKey);
    }

    const healed = await bindEdgelessWorkspaces(session, read);

    // LIN-4759: a lost entry whose workspace the account has since removed (Dismissed here or on another device) is no
    // longer the person's to reconnect; the account page already skips it (accountPageViewOf), and the workspace menu
    // reads the lost list too, so it leaves the list. A removal stays removed.
    for (const entry of lostWorkspaces(session)) {
      if (entry.id && read.removedIds.has(entry.id)) clearLostWorkspace(session, entry.urlKey);
    }

    const lost = new Set(lostWorkspaces(session).map(entry => entry.urlKey));
    for (const entry of read.restorable) {
      if (lost.has(entry.urlKey)) continue;
      if (holds(session.workspaces || [], entry)) continue;
      // A restored entry never counts against the cap (countsAgainstCap), so this cannot throw the limit.
      upsertWorkspace(session, entry);
      result.added.push(entry.urlKey);
    }
    if (!session.activeWorkspaceId && session.workspaces?.length) session.activeWorkspaceId = session.workspaces[0].id;
    // LIN-4759: the account's edge-held Reconnect lines, onto the session for the workspace menu (no database read per
    // page). The whole list is replaced, so a line the account no longer holds (Dismissed, removed, reconnected) goes.
    // Not onto the lost list: that one means a credential failed while its connection stayed.
    writeReconnectLines(session, read.reconnect.filter(line => !holds(session.workspaces || [], { id: line.workspaceId, urlKey: line.urlKey })), LOST_WORKSPACES_MAX);
    return { ok: true, added: result.added, dropped: result.dropped, healed, read };
  }

  /**
   * LIN-4758 (see the file header): bind the viewer to each workspace the session holds that has no edge of any kind.
   * Runs after the removed entries are dropped. The group's edges are already read (`read.liveIds`, `read.removedIds`),
   * so only an entry the group holds no edge for is asked about, in one query for all of them
   * (`listWorkspacesWithNoEdge`); in the common case there is none and nothing is queried. Never throws.
   * @returns {Promise<string[]>} the workspace ids bound
   */
  async function bindEdgelessWorkspaces(session, read) {
    const groupHolds = new Set([...read.liveIds, ...read.removedIds]);
    const entries = new Map();
    for (const w of session.workspaces || []) {
      if (w?.id && !w.isPAT && !groupHolds.has(w.id) && !entries.has(w.id)) entries.set(w.id, w);
    }
    if (!entries.size) return [];
    const healed = [];
    let edgeless = [];
    try {
      edgeless = await accountWorkspaceStore.listWorkspacesWithNoEdge([...entries.keys()]);
      for (const workspaceId of edgeless) {
        try {
          await accountWorkspaceStore.bindAccountToWorkspace(session.accountId, workspaceId);
          healed.push(workspaceId);
          // LIN-3700: every bind records the workspace's registry row beside it (best-effort, never throws, gets only
          // id, urlKey and provider), so the next device's restore can open it rather than show a Reconnect line.
          await recordWorkspace(workspaceStore, entries.get(workspaceId));
        } catch (err) {
          logger.error(`[account-workspace-restore] bind of an edgeless session workspace failed: ${err?.name || 'Error'}`);
        }
      }
    } catch (err) {
      logger.error(`[account-workspace-restore] could not read which session workspaces have no edge: ${err?.name || 'Error'}`);
    }
    // Only when an edgeless workspace was found: a due reconcile with none (or a failed read) logs nothing.
    if (edgeless.length) logger.info?.(`[account-workspace-restore] healed=${healed.length}`);
    return healed;
  }

  /**
   * The throttled page-navigation reconcile (D3): a signed-in GET that asks for HTML, at most once a minute per
   * session. Mounted in server.js after the session middleware and BEFORE the hydration middleware, so a restored
   * connection-backed entry is hydrated on the same request. Never blocks or fails the request.
   * @returns {(req, res, next) => Promise<void>}
   */
  function reconcileMiddleware() {
    return async function reconcileWorkspaces(req, _res, next) {
      try {
        // LIN-4759: the one page-navigation test, shared with opening a workspace (server.js `workspaceFromUrl`). It
        // added one rule to what this checked before (a GET accepting HTML): a path under `/api/` never counts. So an
        // `/api/` GET that sends an HTML Accept no longer reconciles. Those are a page's polls and fetches, never a person
        // arriving on a page; the next real page view (within the minute's stamp) reconciles as before.
        if (isPageNavigation(req)
          && req.session?.accountId
          && workspaceReconcileDue(req.session, now())) {
          await reconcile(req.session);
        }
      } catch (err) {
        logger.error(`[account-workspace-restore] reconcile failed: ${err?.name || 'Error'}`);
      }
      return next();
    };
  }

  /**
   * The account page's view of the session ({@link accountPageViewOf}) over a fresh read of its account.
   * @param {Object} session
   * @returns {Promise<{workspaces: Object[], activeWorkspaceId: string|null, reconnect: Object[]}>}
   */
  async function accountPageView(session) {
    const read = session?.accountId ? await readAccountWorkspaces(session.accountId) : { ok: false };
    return accountPageViewOf(session, read);
  }

  return {
    readAccountWorkspaces,
    reconcile,
    reconcileMiddleware,
    accountPageView,
  };
}
