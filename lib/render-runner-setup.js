// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runner setup page renderer (LIN-3098 S4): `/workspace/:urlKey/runner`.
 *
 * Where a workspace owner turns their own Claude Code session into this
 * workspace's runner, from a phone if need be: tap 1 mints the runner
 * credential (LIN-3059's `getRunnerBootstrap`, public/common.js), tap 2 copies
 * the served runner prompt plus the credential block (public/runner-setup.js).
 *
 * Provider-free and logic-free: the route decides the state and builds the
 * prompt (lib/prompts/runner-kickoff.js); this only renders them. The state
 * decides what can be pressed:
 *
 *   owner               the mint and copy controls (LIN-3849: no switch to turn
 *                       on first; this page is where a keyless owner mints the
 *                       first runner key)
 *   not-owner           a notice; the server mint stays authoritative anyway
 *   no-owner            a notice: the workspace has no recorded owner
 *   unavailable         a notice: the owner check failed; try again
 *
 * `data-account-id` is emitted in the owner states only: it becomes the
 * credential block's `ownerAccountId`. No token is ever rendered here; the
 * bootstrap exists only in the browser, after the mint.
 */

import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { renderSection } from './components/section.js';
import { RUNNER_BOOTSTRAP_TTL_SECONDS, RUNNER_WORKING_TTL_SECONDS } from './proxy-scopes.js';
import { settingsAreaUrl } from './settings-areas.js';

export const RUNNER_SETUP_STATES = Object.freeze(['owner', 'not-owner', 'no-owner', 'unavailable']);

// LIN-3098 S5: the hosted-witness runbook. The app serves no docs/ files, so
// this links the file on GitHub main, as the Dispatch page's integration guide does.
export const RUNNER_WITNESS_RUNBOOK_URL = 'https://github.com/JKershaw/LinearViewer/blob/main/docs/runbooks/runner-hosted-witness.md';

const OWNER_STATES = new Set(['owner']);

function notice(state) {
  switch (state) {
    case 'not-owner':
      return 'Only this workspace\'s owner can set up a runner for it. Ask the owner, or sign in as the owner.';
    case 'no-owner':
      return 'This workspace has no recorded owner yet, so a runner can\'t be set up. Workspaces made before ownership tracking need an operator to assign an owner.';
    case 'unavailable':
      return 'Couldn\'t verify who owns this workspace right now. Try again in a minute.';
    default:
      return '';
  }
}

/**
 * @param {Object} data
 * @param {string} data.state      - one of RUNNER_SETUP_STATES
 * @param {string} data.urlKey
 * @param {string} [data.accountId] - the session account (owner states only)
 * @param {string} data.prompt     - the served runner prompt (buildRunnerKickoff)
 * @param {string} data.baseUrl    - this request's Harbour base URL
 * @param {Object} [options]       - page chrome: deployInfo, openRouterSource, workspaces, workspaceName, featureFlags
 * @returns {string} Complete HTML document.
 */
export function renderRunnerSetupPage(data = {}, options = {}) {
  const { state, urlKey = '', accountId = '', prompt = '', baseUrl = '' } = data;
  const { deployInfo = {}, openRouterSource = null, workspaces = [], workspaceName, featureFlags = {} } = options;
  const key = escapeHtml(urlKey);
  const isOwner = OWNER_STATES.has(state);
  const bootstrapHours = RUNNER_BOOTSTRAP_TTL_SECONDS / 3600;
  const workingHours = RUNNER_WORKING_TTL_SECONDS / 3600;
  // LIN-4698: where both ways of taking work are set up and checked; this page is the Claude Code runner's half.
  const takingWorkHref = settingsAreaUrl(urlKey, 'taking-work');

  const introBody = `<p class="runner-setup-lede">Turn your own Claude Code session into this workspace's runner. It takes the work you dispatch here and runs each item in its own subagent, on your machine, with no Simple Dispatcher.</p>
      <p class="runner-setup-lede" data-testid="runner-setup-which">This is the Claude Code runner, not Simple Dispatcher. Its key is made here and lasts ${workingHours}h. Simple Dispatcher's key is made in <a href="${escapeHtml(takingWorkHref)}" data-testid="runner-setup-taking-work-link">Settings › Taking work</a>, which shows whether each one is working.</p>
      <ol class="runner-setup-steps">
        <li>Tap <strong>create runner prompt</strong>.</li>
        <li>Tap <strong>copy</strong>.</li>
        <li>Within ${bootstrapHours}h, paste it into Claude Code on your laptop.</li>
      </ol>`;

  const controls = isOwner
    ? `<div class="runner-setup-controls">
        <button type="button" class="action-btn save runner-setup-btn" data-testid="runner-setup-mint">create runner prompt</button>
        <button type="button" class="action-btn runner-setup-btn" data-testid="runner-setup-copy" hidden>copy</button>
        <span class="runner-setup-feedback" data-testid="runner-setup-copy-feedback" aria-live="polite"></span>
      </div>
      <p class="runner-setup-error" data-testid="runner-setup-error" role="alert" hidden></p>
      <p class="runner-setup-fallback" data-testid="runner-setup-fallback" hidden>Copying didn't work here. The text below is selected: long-press it and choose <strong>Copy</strong>.</p>
      <textarea class="runner-setup-output" data-testid="runner-setup-output" readonly rows="8" spellcheck="false" autocomplete="off" aria-label="runner prompt and credential" placeholder="Your runner prompt and credential appear here."></textarea>`
    : `<p class="runner-setup-notice" data-testid="runner-setup-notice">${notice(state)}</p>`;

  const setupBody = `${controls}
      <p class="runner-setup-links">See whether it is working, and revoke it any time, in <a href="${escapeHtml(takingWorkHref)}" data-testid="runner-setup-revoke-link">Settings › Taking work</a>.</p>
      <p class="runner-setup-links">To check it works end to end, follow the <a href="${RUNNER_WITNESS_RUNBOOK_URL}" target="_blank" rel="noopener noreferrer" data-testid="runner-setup-runbook-link">witness runbook</a>.</p>`;

  const honestyBody = `<ul class="runner-setup-facts">
        <li><strong>Claude Code only.</strong> opencode has no subagents, so it can't be this runner, and neither can Codex. You need Node 18+ and macOS or Linux (the kit uses Unix sockets); Windows isn't supported.</li>
        <li><strong>The credential.</strong> The copy carries a single-use bootstrap that expires ${bootstrapHours}h after you create it: if more than ${bootstrapHours}h passes before you paste, mint again. Pasted, it becomes a runner credential that lives ${workingHours}h.</li>
        <li><strong>Owner-only, always.</strong> The runner runs only items the workspace owner enqueued, and wakes of the owner's own dispatches; anything else stays queued. The owner-only rule is permanent: it is the runner's own boundary and does not depend on how dispatch grants are enforced server-side.</li>
        <li><strong>If the laptop sleeps</strong>, everything pauses and the runner picks up again when it wakes. <strong>If the laptop closes</strong>, or the session ends, the runner is gone: rows it took stay <code>taken</code> — Harbour keeps that history for the project's lifetime, so nothing expires them — and a parent Autopilot waiting on one hangs. Re-dispatch the task. The next runner session closes out what it can.</li>
        <li><strong>The same-user boundary.</strong> Subagents never receive a token. But the runner credential rests in a credential file on your machine (mode 600), and each item's broker listens on a same-user socket: any process running as the same OS user, subagents included, could read that file or use a live broker. Run only work you'd run yourself.</li>
      </ul>`;

  const promptBody = `<details class="runner-setup-prompt-details">
        <summary>show the prompt</summary>
        <pre class="runner-setup-prompt" data-testid="runner-setup-prompt">${escapeHtml(prompt)}</pre>
      </details>`;

  const mainAttrs = [
    'class="runner-setup-page"',
    'data-testid="runner-setup-page"',
    `data-state="${escapeHtml(state)}"`,
    `data-url-key="${key}"`,
    ...(isOwner ? [`data-account-id="${escapeHtml(accountId)}"`, `data-base-url="${escapeHtml(baseUrl)}"`] : [])
  ].join(' ');

  // LIN-4566 (LIN-4342 piece 5): the page sits in the frame as Claude Code runner (LIN-4698 renamed it from "Run on
  // my machine", which Simple Dispatcher does too), drilled in under Settings (lib/places.js): Settings is lit and
  // "← Settings" is the way back; Settings › Taking work links here. Its name is the h1,
  // the band and the tab. The frame owns <main>, so the page's state and keys ride on its own wrapper, which
  // public/runner-setup.js reads by its test id.
  return renderFrame({
    place: 'runner',
    subtitle: 'Make your own Claude Code session this workspace\'s runner, with no Simple Dispatcher.',
    urlKey,
    workspaceName,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    stylesheets: ['/style.css', '/common-actions.css', '/runner-setup.css'],
    scripts: ['/common.js', '/runner-setup.js'],
    content: `<div ${mainAttrs}>
    ${renderSection({ boxed: true, className: 'runner-setup-section', titleClass: 'section-header', title: 'How it works', body: introBody })}

    ${renderSection({ boxed: true, className: 'runner-setup-section', titleClass: 'section-header', title: 'Set up', body: setupBody })}

    ${renderSection({ boxed: true, className: 'runner-setup-section', titleClass: 'section-header', title: 'Before you start', body: honestyBody })}

    ${renderSection({ boxed: true, className: 'runner-setup-section', titleClass: 'section-header', title: 'The runner prompt', body: promptBody })}
  </div>`,
  });
}
