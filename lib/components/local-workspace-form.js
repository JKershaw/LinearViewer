// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The "create a local workspace" form: the one spec every place renders (LIN-3956, LIN-4687).
 *
 * It POSTs to the non-OAuth bootstrap, `POST /workspace/new` (routes/workspace.js), which is open to a signed-out
 * visitor and makes an account (except under `HARBOUR_SIGN_IN=email`, LIN-4702: there a session with no account is
 * sent to `/auth/email` and the previews' band does not draw the form), so it carries a form nonce: a stateless signed token minted at each render
 * (lib/form-nonce.js), never stored in the session. The route refuses a POST without a valid one, with a cross-site
 * check and a per-address limiter beside it (LIN-4677). Unlike the no-CSRF convention of
 * `/workspace/:urlKey/remove`, which keeps its own posture, this form is not bare. It is offered whatever the
 * Linear/PAT auth config, so local onboarding never depends on OAuth being set up.
 *
 * Four places render it: the login page and workspace-not-found with no workspaces (`renderLocalWorkspaceCta`), the
 * account page's Add a workspace section (a `form` section from `localWorkspaceFormSpec`, via
 * lib/components/add-workspace.js) and the signed-out previews' band (`renderLocalWorkspaceButton`). The signed-in rail
 * drew one until LIN-4705; it now links to Add a workspace. A new place uses one of these three; a hand-written form posting to the route
 * fails `tests/unit/lin-4687-local-workspace-form-census.test.js`, which also renders each place and checks its nonce.
 *
 * Every page carrying a nonce answers `Cache-Control: private, no-store` (`defaultCacheControl`,
 * lib/response-headers.js), so no shared cache can hand one page's nonce to another visitor or outlive it.
 */
import { escapeHtml } from '../utils/html.js';
import { plainFormHtml, hiddenInputsHtml } from './plain-page.js';
import { mintFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../form-nonce.js';

const ACTION = '/workspace/new';

/**
 * What the form makes, in one line, for the Add a workspace page (lib/components/add-workspace.js, LIN-4705). Its words
 * are this form's, as each provider's line is the provider's own (`entryCta.makes`).
 */
export const LOCAL_WORKSPACE_MAKES = 'A new workspace whose tasks Harbour keeps itself, with no tracker to connect first.';

/** The fixed part of the spec. Use {@link localWorkspaceFormSpec} to render: it adds a fresh nonce. */
const LOCAL_WORKSPACE_FORM = Object.freeze({
  action: ACTION,
  method: 'POST',
  fields: Object.freeze([Object.freeze({ name: 'name', label: 'Workspace name', value: '', placeholder: 'Local Workspace', maxlength: 50 })]),
  submitLabel: 'Create a local workspace',
});

/** The hidden nonce field, minted now. */
function nonceField() {
  return { name: 'nonce', value: mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE) };
}

/**
 * The spec for one render: the fixed form plus a nonce minted now, in the shape `plainFormHtml` and a Plain `form`
 * section take.
 * @returns {{action: string, method: string, fields: Array<Object>, hidden: Array<{name: string, value: string}>, submitLabel: string}}
 */
export function localWorkspaceFormSpec() {
  return { ...LOCAL_WORKSPACE_FORM, fields: [...LOCAL_WORKSPACE_FORM.fields], hidden: [nonceField()] };
}

/**
 * The full form (name field and primary submit) in the shared form markup, for the login page and workspace-not-found.
 * The `local-workspace-cta` class is a no-style hook (LIN-461 precedent).
 * @returns {string} HTML fragment
 */
export function renderLocalWorkspaceCta() {
  return plainFormHtml({ ...localWorkspaceFormSpec(), className: 'local-workspace-cta' });
}

/**
 * The one-button form ("+ Local workspace", default name) for a band: the signed-out previews' band. Classes and test
 * id are the place's own.
 * @param {{formClass: string, buttonClass: string, testid: string}} options
 * @returns {string} HTML fragment
 */
export function renderLocalWorkspaceButton({ formClass, buttonClass, testid }) {
  const spec = localWorkspaceFormSpec();
  const hidden = hiddenInputsHtml(spec.hidden);
  return `<form action="${escapeHtml(spec.action)}" method="${escapeHtml(spec.method)}" class="${escapeHtml(formClass)}">${hidden}<button type="submit" class="${escapeHtml(buttonClass)}" data-testid="${escapeHtml(testid)}">+ Local workspace</button></form>`;
}
