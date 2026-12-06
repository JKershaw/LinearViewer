// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The paths that change the session, and the one control that reaches them (LIN-4682).
 *
 * Signing out and starting a sign-in write the session (`/logout` destroys it; each start overwrites
 * `oauthState` and `oauthIntent`). The session cookie is `sameSite: 'lax'`, so a top-level GET from another
 * site carries it: a plain link on any page could sign a person out or wipe a sign-in in progress. So these paths
 * change state on POST only, and only for a same-origin POST (a cross-site one carries no Lax cookie, so a start
 * would mint a new session and replace the person's; lib/post-only-routes.js refuses it). Their GET writes nothing and draws
 * one "Continue" form that POSTs back to the same URL (lib/post-only-routes.js), so a link anyone still emits is a
 * slower path, never a hole.
 *
 * A page that draws a control to one of them draws it through `renderActionControl` (or a helper that calls it,
 * such as `actionRow`, `renderErrorPage` and `renderContinuePage`), which picks a POST form for these paths and a
 * link for everything else, so the fast path stays one click. The one exception is the landing CTA
 * (lib/components/landing-hero.js), which wraps a button it has already rendered in the same form.
 * `tests/unit/lin-4682-post-only-paths.test.js` fails on a link, a `location.href =` or a redirect to one of them.
 */
import { escapeHtml } from '../utils/html.js';

/** The session-changing paths, served on POST; their GET only asks. */
export const POST_ONLY_PATHS = Object.freeze([
  '/logout',
  '/auth/linear',
  '/auth/github',
  '/auth/jira/oauth',
]);

/**
 * Whether a same-site URL (a path, with or without a query) names one of {@link POST_ONLY_PATHS}.
 * @param {*} url
 * @returns {boolean}
 */
export function isPostOnlyUrl(url) {
  if (typeof url !== 'string') return false;
  return POST_ONLY_PATHS.includes(url.split(/[?#]/)[0]);
}

/**
 * One control to `href`: a POST form with one button when `href` is a session-changing path, else a link.
 * The query string stays in the form's `action` (a POST form keeps it; only a GET form drops it), so the
 * handler reads `mode`, `workspace` and `heldConnection` exactly as it did from the link.
 *
 * The form is `display: contents` (`.post-only-form`, public/style.css), so the button sits in the parent's
 * layout as the link did, and carries the link's classes and attributes.
 *
 * @param {Object} opts
 * @param {string} opts.href
 * @param {string} [opts.labelHtml] - the control's content, already escaped
 * @param {string} [opts.label] - the control's text (escaped here); used when `labelHtml` is absent
 * @param {string} [opts.className]
 * @param {string} [opts.attrs] - extra attributes, already escaped (a `data-testid`, say)
 * @returns {string}
 */
export function renderActionControl({ href, labelHtml, label = '', className = '', attrs = '' }) {
  const content = labelHtml ?? escapeHtml(label);
  const extra = attrs ? ` ${attrs}` : '';
  if (isPostOnlyUrl(href)) {
    const classes = ['post-only-button', className].filter(Boolean).join(' ');
    return `<form method="post" action="${escapeHtml(href)}" class="post-only-form"><button type="submit" class="${escapeHtml(classes)}"${extra}>${content}</button></form>`;
  }
  const cls = className ? ` class="${escapeHtml(className)}"` : '';
  return `<a href="${escapeHtml(href)}"${cls}${extra}>${content}</a>`;
}
