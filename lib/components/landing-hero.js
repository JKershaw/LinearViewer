// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Landing Hero Component (LIN-726, Harbour brand S4)
 *
 * The brand lockup + primary sign-in CTAs at the top of the unauthenticated
 * landing page. This owns the *landing's* Harbour branding, distinct from the
 * chrome wordmark (lib/components/wordmark.js) which is explicitly scoped to
 * authenticated chrome and hands the landing visuals to this ticket.
 *
 * Treatment, per LIN-716 / brand S1–S3:
 *   - the anchor mark (S1 anchor glyph) as a themeable inline SVG painted in the
 *     brand `--teal` token (S2), so it tracks light/dark rather than baking a
 *     fixed-colour raster like the favicon does.
 *   - the lowercase `harbour` wordmark on the CLI mono stack
 *     (`--font-structural`) with a trailing teal accent dot — NOT a serif. DM
 *     Serif Display is explicitly rejected; the brand stays in its terminal
 *     aesthetic (mono + sans only).
 *   - the sign-in CTAs, from `signInDoors`: Linear (always), GitHub, Jira and email;
 *     under `HARBOUR_SIGN_IN=email` (LIN-4702) email alone. The GitHub
 *     CTA is gated on `githubEnabled`, threaded in by the caller (LIN-2010:
 *     `getProvider('github').entryCta.isConfigured()`, the provider-owned
 *     `isGitHubConfigured()` predicate — not an inline `process.env` read),
 *     mirroring how `/auth/github` 503s and `renderLoginPage` hides the button
 *     when the GitHub App is unconfigured (LIN-541). When false the GitHub CTA
 *     is omitted entirely — never a dead link.
 *   - the Jira CTA (LIN-1890) is gated the same way on `jiraEnabled`, sourced
 *     from the provider-owned `isJiraOAuthConfigured()` predicate rather than an
 *     inline `process.env` read. The gate is not cosmetic: `/auth/jira/oauth`
 *     503s when JIRA_CLIENT_ID/SECRET/REDIRECT_URI are unset, so an ungated CTA
 *     would promise a sign-in the server cannot deliver. It points at
 *     `?mode=new` explicitly — the route defaults to `new`, but the landing is
 *     the surface where that intent is the whole point, so it is stated rather
 *     than inherited.
 *
 * The wordmark is the page's single `<h1>` (this header replaces the plain
 * `renderPageHeader` title on the landing), so the brand carries the document
 * heading instead of a second, redundant "Harbour" title.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.githubEnabled] - Whether the GitHub OAuth App is
 *   configured. When false the GitHub CTA is omitted.
 * @param {boolean} [opts.emailEnabled] - Whether email sign-in is available
 *   (`isEmailSignInAvailable()`, LIN-1892). When false the email CTA is omitted.
 * @param {boolean} [opts.jiraEnabled] - Whether Jira OAuth 3LO is configured
 *   (`isJiraOAuthConfigured()`). When false the Jira CTA is omitted.
 * @returns {string} Hero HTML (`<header class="landing-hero">`).
 */

import { getProvider } from '../providers/index.js';
import { renderButton } from './button.js';
import { isPostOnlyUrl } from './post-only.js';
import { escapeHtml } from '../utils/html.js';
import { emailOnlySignIn, localSignIn, EMAIL_SIGN_IN_PATH } from '../sign-in-policy.js';

/**
 * The plain definition of Harbour (LIN-3980, outcome 1). It sits under the
 * tagline so a cold visitor learns what the product does inside the first
 * screen, before any slogan is read as a definition. Drafted by the builder and
 * quoted in the PR for review.
 */
export const HARBOUR_PLAIN_SENTENCE =
  'Harbour reads your backlog, writes the next prompt, runs it on your coding agents, and checks the result against real evidence.';

// Feather-style anchor glyph — the S1 anchor mark rendered as a crisp,
// theme-aware inline SVG. Stroke is `currentColor` so `.landing-mark` can paint
// it in the brand teal token and it flips with light/dark.
const ANCHOR_MARK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="3"></circle><line x1="12" y1="22" x2="12" y2="8"></line><path d="M5 12H2a10 10 0 0 0 20 0h-3"></path></svg>';

/**
 * The sign-in doors (LIN-4085): which login paths this deployment offers, one
 * list, read by the hero's buttons, by the signed-out previews' band on /swipe,
 * /swim and /ship (lib/components/navbar.js renderPreviewSignIn, derived from
 * this since LIN-4702) and by the agent onboarding guide
 * (docs/agent-onboarding.md), so none of them can disagree. Linear is always
 * offered; GitHub, Jira and email appear only when configured.
 *
 * Under the email-only policy (`HARBOUR_SIGN_IN=email`, lib/sign-in-policy.js,
 * LIN-4702) email is the only door, and the primary one: the provider starts
 * send a visitor with no account to `/auth/email` anyway (lib/public-routes.js),
 * so offering them would only be a detour. The server refuses to boot with the
 * policy on and email unavailable, so that list is never empty in practice.
 *
 * Under local sign-in (`HARBOUR_SIGN_IN=local`, LIN-4613, lib/local-sign-in.js) the one door is a link to `/`. A
 * visitor sees these doors only when the automatic sign-in did not run, as after a link from another site with no
 * cookie; following the link is a same-origin GET, which signs them in. The provider doors would only fail on a
 * machine with no OAuth settings.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.githubEnabled]
 * @param {boolean} [opts.jiraEnabled]
 * @param {boolean} [opts.emailEnabled]
 * @param {boolean} [opts.emailOnly] - defaults to the policy, `emailOnlySignIn()`
 * @param {boolean} [opts.localOnly] - defaults to the policy, `localSignIn()`
 * @returns {{id: string, label: string, href: string, primary: boolean}[]}
 */
export function signInDoors({ githubEnabled = false, jiraEnabled = false, emailEnabled = false, emailOnly = emailOnlySignIn(), localOnly = localSignIn() } = {}) {
  if (localOnly) return [{ id: 'local', label: 'Open your Harbour', href: '/', primary: true }];
  if (emailOnly) {
    return emailEnabled ? [{ id: 'email', label: 'Continue with email', href: EMAIL_SIGN_IN_PATH, primary: true }] : [];
  }
  const doors = [{ id: 'linear', label: 'Log in with Linear', href: '/auth/linear', primary: true }];
  // LIN-2010: the boolean gate stays a threaded param (callers still decide whether
  // the CTA is live), but the href is sourced from the registry rather than a
  // literal, so it can't drift from entryCta.href.
  if (githubEnabled) doors.push({ id: 'github', label: 'Continue with GitHub', href: getProvider('github')?.entryCta?.href, primary: false });
  if (jiraEnabled) doors.push({ id: 'jira', label: 'Continue with Jira', href: getProvider('jira')?.entryCta?.href, primary: false });
  // LIN-1892: email is an identity type, not a registry provider, so its href is
  // the email door's own route. The caller reads isEmailSignInAvailable()
  // (lib/email-availability.js) — hidden, never a 503.
  if (emailEnabled) doors.push({ id: 'email', label: 'Continue with email', href: EMAIL_SIGN_IN_PATH, primary: false });
  return doors;
}

/**
 * The sign-in buttons (LIN-3980, outcome 4). The hero is their one caller since
 * LIN-4649 removed the "Try it yourself" section; the doors come from
 * `signInDoors`, so Linear is always offered and the rest are gated (under the
 * email-only policy, email alone).
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.githubEnabled]
 * @param {boolean} [opts.jiraEnabled]
 * @param {boolean} [opts.emailEnabled]
 * @param {boolean} [opts.emailOnly] - undefined reads the policy (signInDoors' default)
 * @returns {string} The buttons, unwrapped, each with `data-testid="landing-cta-<door>"`.
 */
function renderSignInCtas({ githubEnabled = false, jiraEnabled = false, emailEnabled = false, emailOnly } = {}) {
  // LIN-3980 outcome 9: every sign-in button is the shared button (renderButton).
  // Linear is the filled primary; the others are the neutral .btn. `.landing-cta`
  // only carries the hero's size, and `.landing-cta-linear` only its ink.
  // LIN-4682: a door to a sign-in start is a POST form holding the same button; the email door stays a link.
  const cta = ({ id, label, href, primary = false }) => {
    const post = isPostOnlyUrl(href);
    const button = renderButton({
      label,
      as: post ? 'button' : 'a',
      type: 'submit',
      variant: primary ? 'primary' : undefined,
      className: `landing-cta landing-cta-${id}${post ? ' post-only-button' : ''}`,
      attrs: `${post ? '' : `href="${escapeHtml(href)}" `}data-testid="landing-cta-${id}"`,
    });
    return post ? `<form method="post" action="${escapeHtml(href)}" class="post-only-form">${button}</form>` : button;
  };
  // An undefined `emailOnly` takes signInDoors' default, the policy.
  const doors = signInDoors({ githubEnabled, jiraEnabled, emailEnabled, emailOnly });
  const byId = Object.fromEntries(doors.map((d) => [d.id, d]));
  // LIN-4702: the email-only list has no Linear door; draw whatever it holds. The layout below is today's, kept
  // byte for byte for every list that has Linear.
  if (!byId.linear) return doors.map(cta).join('\n      ');
  const linearCta = cta(byId.linear);
  const githubCta = byId.github ? cta(byId.github) : '';
  const jiraCta = byId.jira ? cta(byId.jira) : '';
  const emailCta = byId.email ? cta(byId.email) : '';
  return `${linearCta}
      ${githubCta}
      ${jiraCta}
      ${emailCta}`;
}

export function renderLandingHero({ githubEnabled = false, jiraEnabled = false, emailEnabled = false, emailOnly } = {}) {
  return `<header class="landing-hero" data-testid="landing-hero">
    <div class="landing-mark" aria-hidden="true">${ANCHOR_MARK_SVG}</div>
    <h1 class="landing-wordmark">harbour<span class="landing-wordmark-accent" aria-hidden="true">.cat</span></h1>
    <p class="landing-tagline">Keep human intent in command of AI execution</p>
    <p class="landing-plain" data-testid="landing-plain">${HARBOUR_PLAIN_SENTENCE}</p>
    <div class="landing-ctas">
      ${renderSignInCtas({ githubEnabled, jiraEnabled, emailEnabled, emailOnly })}
    </div>
  </header>`;
}
