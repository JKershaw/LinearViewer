// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The account page (`GET /account`, LIN-1892 S2 item 6; LIN-4701, D8 of plan-38a81de8): who you are signed in as,
 * your workspaces and where you are now, the workspaces to reconnect, adding a workspace, and signing out.
 *
 * It is the account page for every signed-in session, with or without workspaces (it used to be only the
 * zero-workspace landing, and said workspaces "don't follow you to a new device yet"; since LIN-4701 they do: the
 * session's list is rebuilt from the account, lib/account-workspace-restore.js).
 *
 * A Reconnect line is a workspace the account holds (a live account-workspace edge) that this session cannot open:
 * its credential was revoked or lost, or it predates Connections. It offers the provider's add-source sign-in (adding
 * it again brings it back) and Dismiss, which records that the person does not hold it any more (the edge's removal
 * mark, `POST /account/workspaces/dismiss`, routes/email-auth.js).
 * The Reconnect section is `#reconnect`: the workspace menu's Needs reconnecting lines link there (LIN-4759).
 *
 * It is also the page that adds a workspace (LIN-4705): its Add a workspace section (`#add-workspace`) is drawn by
 * lib/components/add-workspace.js, the one reader of a provider's `entryCta` for adding, and every other "add a
 * workspace" control (the rail, workspace-not-found) links to it. So it answers a session that holds workspaces but has
 * no account (a PAT session, dev only: `assertNoPATInProduction`, LIN-4073) too, with no email line and no sign-out row;
 * a session with neither an account nor a workspace is signed out and is sent to `/` (routes/email-auth.js).
 *
 * Imported only by routes/email-auth.js. It imports downward into the provider/auth import cycle (the registry, via
 * lib/components/add-workspace.js), which is allowed: no cycle member imports this module (N6).
 *
 * LIN-3956: a Plain page with `rows` and a `form`; it links settings.css for the rows. LIN-4567: it sits in the
 * public frame (no rail), "Your account" is its one h1, and the band names the email and the active workspace
 * (lib/components/frame.js frameViewer).
 */
import { escapeHtml } from './utils/html.js';
import { renderPublicFrame } from './components/frame.js';
import { renderPlainColumn } from './components/plain-page.js';
import { actionRow, staticRow, hiddenInputs } from './components/settings-row.js';
import { workspaceLabel } from './workspace-lookup.js';
import { renderActionControl } from './components/post-only.js';
import { SIGN_OUT_LABEL, SIGN_OUT_NOTE } from './components/sign-out.js';
import { addWorkspaceChoices, addWorkspaceSections } from './components/add-workspace.js';

/** Where Dismiss posts (routes/email-auth.js). */
export const ACCOUNT_DISMISS_PATH = '/account/workspaces/dismiss';

/** The sign-in that adds a workspace of this kind again, or null (a provider with no sign-in, or one Harbour no longer registers). */
function reconnectCta(provider, choices) {
  return choices.find(choice => choice.name === provider) || null;
}

function workspaceRows(workspaces, activeWorkspaceId) {
  if (!workspaces.length) {
    return staticRow({ label: 'No workspaces yet', valueHtml: 'add one below', testid: 'account-home-workspaces-none' });
  }
  return workspaces.map(ws => actionRow({
    href: `/workspace/${encodeURIComponent(ws.urlKey)}/`,
    label: workspaceLabel(ws),
    note: ws.id === activeWorkspaceId ? 'You are here' : '',
    testid: `account-home-workspace-${ws.urlKey}`,
  })).join('');
}

function reconnectRows(reconnect, choices) {
  return reconnect.map((line, i) => {
    const name = workspaceLabel(line) || line.workspaceId || 'a workspace';
    const key = line.urlKey || line.workspaceId || String(i);
    const cta = line.provider ? reconnectCta(line.provider, choices) : null;
    // The bare sign-in (`signInHref`): a Reconnect brings back the workspace it lost, it does not pick a fresh one.
    const again = cta
      ? renderActionControl({ href: cta.signInHref, label: `Connect ${cta.label}`, className: 'settings-action', attrs: `data-testid="account-home-reconnect-go-${escapeHtml(key)}"` })
      : '';
    const fields = [];
    if (line.workspaceId) fields.push(['workspaceId', line.workspaceId]);
    if (line.urlKey) fields.push(['urlKey', line.urlKey]);
    const dismiss = `<form action="${ACCOUNT_DISMISS_PATH}" method="POST" class="settings-form">${hiddenInputs(fields)}<button type="submit" class="settings-action" data-testid="account-home-reconnect-dismiss-${escapeHtml(key)}">Dismiss</button></form>`;
    return staticRow({
      label: `Reconnect ${name}`,
      note: cta ? `Its sign-in no longer works here. Connect ${cta.label} again to bring it back, or dismiss it.` : 'Its sign-in no longer works here. Add it again below, or dismiss it.',
      extraHtml: `${again}${dismiss}`,
      testid: `account-home-reconnect-${key}`,
    });
  }).join('');
}

/**
 * @param {Object} options
 * @param {string[]} [options.emails] - the account's email identities (normalised)
 * @param {Object[]} [options.workspaces] - the session's workspaces
 * @param {string|null} [options.activeWorkspaceId]
 * @param {Array<{workspaceId: string|null, urlKey: string|null, provider: string|null, name: string|null}>} [options.reconnect]
 * @param {boolean} [options.hasAccount] - false for a session with workspaces and no account (PAT mode): no who line,
 *   no sign-out row
 * @returns {string} Full HTML document
 */
export function renderAccountHomePage({ emails = [], workspaces = [], activeWorkspaceId = null, reconnect = [], hasAccount = true } = {}) {
  const who = !hasAccount
    ? ''
    : emails.length
      ? `Signed in as ${emails.map(escapeHtml).join(', ')}`
      : 'Signed in';
  // The active workspace, or the first one when the session's pointer is unset or stale (getActiveWorkspace's rule).
  const active = workspaces.find(ws => ws.id === activeWorkspaceId) || workspaces[0] || null;
  const where = active
    ? `<p data-testid="account-home-where">You are in ${escapeHtml(workspaceLabel(active))}.</p>`
    : '';
  const choices = addWorkspaceChoices({ workspaces });
  const intro = [who ? `<p data-testid="account-home-email">${who}</p>` : '', where].filter(Boolean).join('\n      ');

  return renderPublicFrame({
    title: 'Your account',
    stylesheets: ['/style.css', '/settings.css'],
    content: renderPlainColumn({
      attrs: 'data-testid="account-home"',
      sections: [
        ...(intro ? [{ kind: 'html', body: intro }] : []),
        { kind: 'rows', title: 'Your workspaces', rowsHtml: workspaceRows(workspaces, active?.id || null), testid: 'account-home-workspaces' },
        ...(reconnect.length ? [{ kind: 'rows', title: 'Reconnect', rowsHtml: reconnectRows(reconnect, choices), id: 'reconnect', testid: 'account-home-reconnect' }] : []),
        ...addWorkspaceSections({ workspaces, active }),
        ...(hasAccount ? [{ kind: 'rows', title: 'Session', rowsHtml: actionRow({ href: '/logout', label: SIGN_OUT_LABEL, note: SIGN_OUT_NOTE, testid: 'account-home-logout' }) }] : []),
      ],
    }),
  });
}
