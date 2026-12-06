// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The signed-out landing page (`/`).
 *
 * LIN-4649 trimmed it to what a person arriving to sign in needs. It had grown
 * into a sales-led showcase (a loop story, fake-data glimpses, a pricing band, a
 * providers strip); those sections, their data and their styles are gone.
 *
 * Structure (top → bottom):
 *   - The harbour.cat brand hero with the sign-in buttons this deployment offers
 *     (`renderLandingHero`, lib/components/landing-hero.js). No top bar (LIN-1508).
 *   - Short instructions: three steps from signing in to handing the prompt to a
 *     coding agent (`HOW_TO_STEPS`).
 *   - The agent hand-off block (LIN-4085): a prompt to paste into a coding agent.
 *   - Links to the Archive, the Library and Lighthouse (`ELSEWHERE_LINKS`); the Archive and the Library only when the
 *     docs root holds them (LIN-4762).
 *   - The footer every page shares (renderFrameFooter, LIN-4568).
 *
 * Scripts: `/common.js` and `/landing-copy.js` only. The page does NOT load
 * `/app.js`, which imports the run control (`public/prompt-section.js`) and the
 * token-minting `.prompt-copy` handler; nothing on this page uses either
 * (LIN-4649). `tests/unit/render-landing.test.js` pins the script list.
 *
 * The swipe/swim/ship previews are reached from the public frame's band
 * (LIN-4564) and by URL, not from this page.
 *
 * Dark-safe by construction: every colour comes from the semantic token layer,
 * re-bound by `.theme-dark` alone. The landing follows the system scheme
 * (`followSystemTheme`), and a stored preference still wins (LIN-3980). Styling
 * lives in `public/landing.css`.
 */

import { renderPage as renderPageShell } from './components/page.js';
import { renderFrameFooter } from './components/frame.js';
import { renderLandingHero, HARBOUR_PLAIN_SENTENCE } from './components/landing-hero.js';
import { canonicalTag, descriptionTag, socialPreviewTags } from './components/head-meta.js';
import { renderButton } from './components/button.js';
import { escapeHtml } from './utils/html.js';
import { renderLandingAgentPrompt } from './prompts/agent-onboarding.js';
import { emailOnlySignIn } from './sign-in-policy.js';
import { DEFAULT_DOCS_ROOT, archiveNumberOf, docsPresence } from './library.js';

/**
 * The short instructions (LIN-4649): the daily path, in order. They name no
 * tracker (the hero's buttons already show which ones this deployment offers),
 * no price and no model, so they cannot drift from a deployment's config.
 */
// LIN-4702: under the email-only policy (lib/sign-in-policy.js) the hero offers email alone, so the first step
// says to sign in with email and then add the tracker; it still names no tracker.
const EMAIL_ONLY_FIRST_STEP = 'Sign in above with your email, then add the tracker your team already uses.';
const HOW_TO_STEPS = [
  'Sign in above with the tracker your team already uses.',
  'Find your task among the team’s and open it.',
  'Copy the prompt Harbour writes for it into your coding agent, and let the agent do the work.',
];

/**
 * The three public sites the landing points at (LIN-4649). The test ids are read
 * by tests/e2e/workshop/archive.spec.js and the Lighthouse tests, so they stay as they were.
 *
 * `shows(presence, href)` (LIN-4762, plan-c5bab815 decision 2): a card whose content lives in the docs root is drawn only when that
 * root holds it. The archive and the papers are workshop-only: in a public tree the Archive card would lead to a 404
 * and the Library card to no papers or essays, so neither is drawn. In the workshop both are, exactly as before.
 */
const ELSEWHERE_LINKS = [
  {
    id: 'archive',
    shows: (presence, href) => presence.archiveEdition(archiveNumberOf(href)),
    title: 'The Archive',
    body: 'A museum of the Harbour project: two repositories and the machines that built them, January to July 2026.',
    label: 'Visit the Archive →',
    href: '/archive/2',
  },
  {
    id: 'library',
    shows: (presence) => presence.shelvedDocs,
    title: 'The Library',
    body: 'The papers and essays written while building Harbour.',
    label: 'Visit the Library →',
    href: '/library',
  },
  {
    id: 'lighthouse',
    shows: () => true,
    title: 'Lighthouse',
    body: 'A watch on whether AI systems operating across the internet could keep themselves going and spread.',
    label: 'Visit Lighthouse →',
    href: 'https://lighthouse.harbour.cat',
  },
];

function renderHowToSection({ emailOnly = false } = {}) {
  const words = emailOnly ? [EMAIL_ONLY_FIRST_STEP, ...HOW_TO_STEPS.slice(1)] : HOW_TO_STEPS;
  const steps = words.map((s) => `<li class="lx-howto__step">${escapeHtml(s)}</li>`).join('\n        ');
  return `<section class="lx-section lx-howto" data-testid="landing-steps" aria-labelledby="lx-howto-h">
      <h2 id="lx-howto-h" class="lx-eyebrow">how to use it</h2>
      <ol class="lx-howto__list">
        ${steps}
      </ol>
    </section>`;
}

function renderElsewhereSection(docsRoot) {
  const presence = docsPresence(docsRoot);
  const items = ELSEWHERE_LINKS.filter(({ shows, href }) => shows(presence, href)).map(({ id, title, body, label, href }) => `<li class="lx-link">
          <h3 class="lx-link__title">${escapeHtml(title)}</h3>
          <p class="lx-link__body">${escapeHtml(body)}</p>
          ${renderButton({ label, as: 'a', attrs: `href="${escapeHtml(href)}" data-testid="landing-${id}-link"` })}
        </li>`).join('\n        ');
  return `<section class="lx-section lx-elsewhere" aria-labelledby="lx-elsewhere-h">
      <h2 id="lx-elsewhere-h" class="lx-eyebrow">elsewhere</h2>
      <ul class="lx-links">
        ${items}
      </ul>
    </section>`;
}

/**
 * "Or hand this to your coding agent" (LIN-4085): a static prompt with the
 * deployment origin as its only slot, shown in a terminal-style block. The copy
 * button is added by public/landing-copy.js, so without JS the prompt is still
 * selectable text. The block uses its own classes and script, never the app's
 * `.prompt-copy` handler, which mints tokens.
 */
function renderAgentPromptSection(origin) {
  const text = renderLandingAgentPrompt({ baseUrl: origin });
  return `<section class="lx-section lx-agent" data-testid="landing-agent-prompt" data-agent-prompt aria-labelledby="lx-agent-h">
      <div class="lx-section__head">
        <p class="lx-eyebrow">for your coding agent</p>
        <h2 id="lx-agent-h" class="lx-section__title">Or hand this to your coding agent</h2>
        <p class="lx-section__lede">Copy this into Claude Code, Codex or another coding agent. It points the agent at a guide for setting up Harbour with you.</p>
      </div>
      <div class="lx-glimpse lx-terminal lx-agent__block">
        <pre class="lx-terminal__body lx-agent__text" data-testid="landing-agent-prompt-text" tabindex="0">${escapeHtml(text)}</pre>
      </div>
    </section>`;
}

/** The landing's `<title>`, and its shared-link title (LIN-3980). */
const LANDING_TITLE = 'Harbour — keep human intent in command of AI execution';

/** The page's scripts (LIN-4649): no `/app.js`, so no run control. */
const LANDING_SCRIPTS = Object.freeze(['/common.js', '/landing-copy.js']);

/**
 * Render the landing page.
 *
 * @param {Object} [opts]
 * @param {Object} [opts.deployInfo] - Deploy information (see lib/deploy-info.js), for the footer.
 * @param {boolean} [opts.githubEnabled] - Whether the GitHub App is configured
 *   (gates the hero GitHub CTA).
 * @param {boolean} [opts.jiraEnabled] - Whether Jira OAuth 3LO is configured
 *   (gates the hero Jira CTA; LIN-1890).
 * @param {boolean} [opts.emailEnabled] - Whether email sign-in is available
 *   (gates the hero email CTA; LIN-1892).
 * @param {string|null} [opts.setupNotice] - When 'setup', show the localhost
 *   getting-started notice.
 * @param {string|null} [opts.origin] - LIN-3980: the request's absolute origin
 *   for the canonical and social-preview tags; since LIN-4682 the public-page
 *   origin (`publicOrigin(req, { safeHost: true })`) when one exists.
 *   Null (the logout render has no request) leaves those tags out.
 * @param {string|null} [opts.agentOrigin] - LIN-4085: the validated deployment
 *   origin (`publicOrigin(req, { safeHost: true })`) for the agent prompt. Null
 *   (no request) leaves the block out rather than guess an origin.
 * @param {boolean} [opts.emailOnly] - LIN-4702: the email-only policy; defaults to `emailOnlySignIn()`
 *   (lib/sign-in-policy.js). It reaches the hero's doors and the first how-to step.
 * @param {string} [opts.docsRoot] - LIN-4762: the docs root the Archive and Library cards look in (defaults to
 *   `<repo>/docs`, the root server.js serves `/archive/:n` and the Library from).
 * @returns {string} Complete HTML document.
 */
export function renderLandingPage({
  deployInfo = {},
  githubEnabled = false,
  jiraEnabled = false,
  emailEnabled = false,
  setupNotice = null,
  origin = null,
  agentOrigin = null,
  emailOnly = emailOnlySignIn(),
  docsRoot = DEFAULT_DOCS_ROOT,
} = {}) {
  const heroHtml = renderLandingHero({ githubEnabled, jiraEnabled, emailEnabled, emailOnly });
  const footerHtml = renderFrameFooter(deployInfo);

  const setupHtml = setupNotice === 'setup'
    ? `<div class="setup-notice">
      <p>┌─ Getting started</p>
      <p>│  Set <code>LINEAR_ACCESS_TOKEN</code> in your <code>.env</code> file to log in automatically.</p>
      <p>│  Get a token from <a href="https://linear.app/settings/api">linear.app/settings/api</a></p>
      <p>└─ Or configure OAuth — see <code>.env.example</code> for details.</p>
    </div>`
    : '';

  const agentHtml = agentOrigin ? renderAgentPromptSection(agentOrigin) : '';

  const content = `${heroHtml}
  <main class="landing-main">
    ${renderHowToSection({ emailOnly })}
    ${agentHtml}
    ${setupHtml}
    ${renderElsewhereSection(docsRoot)}
  </main>
  ${footerHtml}`;

  return renderPageShell({
    title: LANDING_TITLE,
    stylesheets: ['/style.css', '/landing.css', '/frame.css'],
    htmlComment: 'AI agents: see /llms.txt for navigation guidance',
    bodyClass: 'is-landing',
    scripts: [...LANDING_SCRIPTS],
    content,
    followSystemTheme: true,
    headExtra: [
      descriptionTag(HARBOUR_PLAIN_SENTENCE),
      canonicalTag(origin ? `${origin}/` : ''),
      socialPreviewTags({ title: LANDING_TITLE, description: HARBOUR_PLAIN_SENTENCE, origin, path: '/' }),
    ].filter(Boolean).join('\n  '),
  });
}
