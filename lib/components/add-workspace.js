// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Add a workspace (LIN-4705): the one place that makes a new workspace.
 *
 * Two acts used to share the same verbs. Making a new workspace, and adding a tracker to the workspace you are in, were
 * offered side by side in the rail ("+ Linear", "+ GitHub Issues", "+ Jira", "+ Local workspace"), on the account page,
 * on workspace-not-found and in Settings › Sources (whose Linear row made a separate workspace, and whose GitHub row had
 * a second "as a new workspace" link). The cause was that no surface owned the meaning: each drew its own verbs from the
 * provider registry. Now:
 *   - this module is the only reader of a provider's `entryCta` for adding a workspace, and the Add a workspace section of
 *     the account page (`/account#add-workspace`, lib/render-account-home.js) is the only page that draws it;
 *   - every other place that starts a new workspace (the rail's one "Add workspace", workspace-not-found for a viewer who
 *     has workspaces) links here, by {@link ADD_WORKSPACE_HREF};
 *   - Settings › Sources only adds a tracker to the workspace you are in (lib/render-settings.js `addSourceRow`).
 * `tests/unit/lin-4705-add-workspace-census.test.js` renders every surface and fails a fourth that draws its own.
 *
 * Each choice says, in one line, what it makes. The line is the provider's own declared fact (`entryCta.makes`), next to
 * the `href` and `isConfigured` it already declares, so it is never retyped here. The blank (local) workspace is the one
 * form spec (lib/components/local-workspace-form.js) and its line is that module's.
 *
 * Signed-out sign-in (the login page, the landing, the previews' band) is not adding a workspace and does not read this.
 */
import { escapeHtml } from '../utils/html.js';
import { getAllProviders } from '../providers/index.js';
import { withHeldMarker } from '../held-connection-entry.js';
import { actionRow } from './settings-row.js';
import { localWorkspaceFormSpec, LOCAL_WORKSPACE_MAKES } from './local-workspace-form.js';
import { settingsAreaUrl } from '../settings-areas.js';
import { workspaceLabel } from '../workspace-lookup.js';

/** The page that adds a workspace: the account page, which every signed-in session can open, with or without one. */
export const ADD_WORKSPACE_PATH = '/account';

/** The Add a workspace section's id on that page. */
export const ADD_WORKSPACE_ANCHOR = 'add-workspace';

/** Where every "add a workspace" control leads. */
export const ADD_WORKSPACE_HREF = `${ADD_WORKSPACE_PATH}#${ADD_WORKSPACE_ANCHOR}`;

/** The control's words, the same wherever it is drawn. */
export const ADD_WORKSPACE_LABEL = 'Add workspace';

/**
 * The tracker-backed ways to make a new workspace, in registry order: each provider that declares an `entryCta` this
 * server has configured. Linear is left out when a workspace came from a personal token (PAT mode, dev only: its
 * `/auth/linear` would replace the token's own workspace).
 *
 * `href` carries the held-connection marker (`withHeldMarker`) when the viewer has at least one workspace, as the rail's
 * add rows did, so GitHub can offer an installation the account already holds instead of re-running OAuth. With no
 * workspace the marker is inert (`isFreshNewWorkspaceIntent` needs one), so it is left off. `signInHref` is always the
 * bare start, for a Reconnect line, which brings back a lost workspace rather than making a fresh one.
 *
 * @param {{workspaces?: Array<{isPAT?: boolean}>}} [opts]
 * @returns {Array<{name: string, label: string, href: string, signInHref: string, makes: string}>}
 */
export function addWorkspaceChoices({ workspaces = [] } = {}) {
  const list = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const hasPAT = list.some(w => w.isPAT);
  const held = list.length > 0;
  return getAllProviders()
    .filter(p => p.entryCta && p.entryCta.isConfigured())
    .filter(p => !(p.name === 'linear' && hasPAT))
    .map(p => ({
      name: p.name,
      label: p.ui?.displayName || p.name,
      href: held ? withHeldMarker(p.entryCta.href, p) : p.entryCta.href,
      signInHref: p.entryCta.href,
      makes: p.entryCta.makes || '',
    }));
}

/**
 * The Add a workspace part of the account page, as Plain sections (lib/components/plain-page.js): the tracker choices,
 * the blank workspace form, and one line for the other act, adding a tracker to a workspace you already have.
 *
 * @param {Object} [opts]
 * @param {Object[]} [opts.workspaces] - the session's workspaces
 * @param {{urlKey: string, name?: string}|null} [opts.active] - the workspace the viewer is in, if any
 * @returns {Array<Object>} Plain sections
 */
export function addWorkspaceSections({ workspaces = [], active = null } = {}) {
  const rowsHtml = addWorkspaceChoices({ workspaces })
    .map(c => actionRow({ href: c.href, label: `${c.label} workspace`, note: c.makes, testid: `account-home-add-${c.name}` }))
    .join('');
  const trackerLine = active?.urlKey
    ? `To add a tracker to a workspace you already have, use that workspace's Settings › Sources, such as <a href="${escapeHtml(settingsAreaUrl(active.urlKey, 'sources'))}" data-testid="add-workspace-sources-link">${escapeHtml(workspaceLabel(active))}'s</a>. That makes no new workspace.`
    : 'To add a tracker to a workspace you already have, open it and use Settings › Sources. That makes no new workspace.';
  return [
    ...(rowsHtml ? [{ kind: 'rows', title: 'Add a workspace', rowsHtml, note: 'Each of these makes a new workspace.', testid: 'account-home-sources', id: ADD_WORKSPACE_ANCHOR }] : []),
    { kind: 'form', title: rowsHtml ? 'Or start a blank workspace' : 'Add a workspace', note: LOCAL_WORKSPACE_MAKES, ...localWorkspaceFormSpec(), ...(rowsHtml ? {} : { id: ADD_WORKSPACE_ANCHOR }) },
    { kind: 'html', title: 'Add a tracker instead', body: `<p data-testid="add-workspace-tracker-line">${trackerLine}</p>` },
  ];
}

/**
 * The one "Add workspace" control for a menu (the rail's workspace menu): a link to the Add a workspace section.
 * @param {{className: string, testid: string}} opts
 * @returns {string}
 */
export function renderAddWorkspaceLink({ className, testid }) {
  return `<a href="${escapeHtml(ADD_WORKSPACE_HREF)}" class="${escapeHtml(className)}" data-testid="${escapeHtml(testid)}">${escapeHtml(ADD_WORKSPACE_LABEL)}</a>`;
}
