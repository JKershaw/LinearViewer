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
 *
 * Imported only by routes/email-auth.js. It imports downward into the provider/auth import cycle (the registry, and
 * the local-workspace form spec), which is allowed: no cycle member imports this module (N6).
 *
 * LIN-3956: a Plain page with `rows` and a `form`; it links settings.css for the rows. LIN-4567: it sits in the
 * public frame (no rail), "Your account" is its one h1, and the band names the email and the active workspace
 * (lib/components/frame.js frameViewer).
 */
import { escapeHtml } from './utils/html.js';
import { renderPublicFrame } from './components/frame.js';
import { renderPlainColumn } from './components/plain-page.js';
import { actionRow, staticRow, hiddenInputs } from './components/settings-row.js';
import { renderActionControl } from './components/post-only.js';
import { SIGN_OUT_LABEL, SIGN_OUT_NOTE } from './components/sign-out.js';
import { getAllProviders } from './providers/index.js';
import { localWorkspaceFormSpec } from './components/local-workspace-form.js';

/** Where Dismiss posts (routes/email-auth.js). */
export const ACCOUNT_DISMISS_PATH = '/account/workspaces/dismiss';

/**
 * The "add a workspace" CTAs, in registry order: every provider with an
 * `entryCta` whose `isConfigured()` is true (Linear always; GitHub and Jira
 * when their apps are configured; GitHub Projects and Local have none).
 * @returns {Array<{name: string, label: string, href: string}>}
 */
export function accountHomeSourceCtas() {
  return getAllProviders()
    .filter(provider => provider.entryCta && provider.entryCta.isConfigured())
    .map(provider => ({
      name: provider.name,
      label: provider.ui?.displayName || provider.name,
      href: provider.entryCta.href,
    }));
}

/** The sign-in that adds a workspace of this kind again, or null (GitHub Projects connects through GitHub). */
function reconnectCta(provider, ctas) {
  const name = provider === 'github-projects' ? 'github' : provider;
  return ctas.find(cta => cta.name === name) || null;
}

function workspaceRows(workspaces, activeWorkspaceId) {
  if (!workspaces.length) {
    return staticRow({ label: 'No workspaces yet', valueHtml: 'add one below', testid: 'account-home-workspaces-none' });
  }
  return workspaces.map(ws => actionRow({
    href: `/workspace/${encodeURIComponent(ws.urlKey)}/`,
    label: ws.name || ws.urlKey,
    note: ws.id === activeWorkspaceId ? 'You are here' : '',
    testid: `account-home-workspace-${ws.urlKey}`,
  })).join('');
}

function reconnectRows(reconnect, ctas) {
  return reconnect.map((line, i) => {
    const name = line.name || line.urlKey || line.workspaceId || 'a workspace';
    const key = line.urlKey || line.workspaceId || String(i);
    const cta = line.provider ? reconnectCta(line.provider, ctas) : null;
    const again = cta
      ? renderActionControl({ href: cta.href, label: `Connect ${cta.label}`, className: 'settings-action', attrs: `data-testid="account-home-reconnect-go-${escapeHtml(key)}"` })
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
 * @returns {string} Full HTML document
 */
export function renderAccountHomePage({ emails = [], workspaces = [], activeWorkspaceId = null, reconnect = [] } = {}) {
  const who = emails.length
    ? `Signed in as ${emails.map(escapeHtml).join(', ')}`
    : 'Signed in';
  // The active workspace, or the first one when the session's pointer is unset or stale (getActiveWorkspace's rule).
  const active = workspaces.find(ws => ws.id === activeWorkspaceId) || workspaces[0] || null;
  const where = active
    ? `<p data-testid="account-home-where">You are in ${escapeHtml(active.name || active.urlKey)}.</p>`
    : '';
  const ctas = accountHomeSourceCtas();
  const ctaRows = ctas
    .map(cta => actionRow({ href: cta.href, label: `Connect ${cta.label}`, testid: `account-home-add-${cta.name}` }))
    .join('');

  return renderPublicFrame({
    title: 'Your account',
    stylesheets: ['/style.css', '/settings.css'],
    content: renderPlainColumn({
      attrs: 'data-testid="account-home"',
      sections: [
        {
          kind: 'html',
          body: `<p data-testid="account-home-email">${who}</p>${where ? `\n      ${where}` : ''}`,
        },
        { kind: 'rows', title: 'Your workspaces', rowsHtml: workspaceRows(workspaces, active?.id || null), testid: 'account-home-workspaces' },
        ...(reconnect.length ? [{ kind: 'rows', title: 'Reconnect', rowsHtml: reconnectRows(reconnect, ctas), testid: 'account-home-reconnect' }] : []),
        ...(ctaRows ? [{ kind: 'rows', title: 'Add a workspace', rowsHtml: ctaRows, testid: 'account-home-sources' }] : []),
        { kind: 'form', title: 'Create a local workspace', ...localWorkspaceFormSpec() },
        { kind: 'rows', title: 'Session', rowsHtml: actionRow({ href: '/logout', label: SIGN_OUT_LABEL, note: SIGN_OUT_NOTE, testid: 'account-home-logout' }) },
      ],
    }),
  });
}
