// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Proxy Page Renderer: "Connect an agent" (LIN-4562: the first page on the frame).
 *
 * Generates HTML for the standalone /proxy page (the URL is unchanged; the rail calls it Connect an agent).
 * Displays: ready-to-copy prompt, where keys are made and listed, curl examples, event log.
 * LIN-4699: a key is made by hand in one place, Settings › Agent access › New key, so this page
 * links there instead of drawing a second form (its Agent Prompt still makes a copy's key).
 */

import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { renderSection } from './components/section.js';
import { renderSurface } from './components/surface.js';
import { settingsAreaUrl } from './settings-areas.js';
import { KEY_LIFETIMES, NEW_KEY_PLACE } from './key-words.js';

/**
 * Renders the proxy page.
 *
 * @param {Object} [options] - Optional settings
 * @returns {string} Complete HTML document
 */
export function renderProxyPage(options = {}) {
  // LIN-4759: the frame names the workspace (workspaceLabel, from the session's list); a caller passes no name. A caller
  // still passing one first would shift its options into this slot, so it fails here instead of rendering a blank page.
  if (typeof options === 'string') throw new TypeError('renderProxyPage(options): the workspace name is not an argument (LIN-4759)');
  const { deployInfo = {}, urlKey = null, openRouterSource = null, workspaces = [], featureFlags = {} } = options;

  const encodedUrlKey = escapeHtml(urlKey);

  return renderFrame({
    place: 'connect',
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    subtitle: 'Let AI agents work with this workspace\'s issues through secure proxy tokens',
    stylesheets: ['/style.css', '/common-actions.css', '/proxy.css'],
    scripts: ['/common.js', { module: '/app.js' }, '/proxy.js'],
    content: `    ${renderSection({ boxed: true, className: 'proxy-section', titleClass: 'section-header proxy-section-header', title: 'Agent Prompt', body: `<p class="proxy-hint">Generate a token, then copy the prompt below into any AI agent. The agent will receive instructions and credentials to work with this workspace's issues, whichever tracker backs it.</p>
      ${renderSurface({ className: 'proxy-prompt-box', attrs: `data-url-key="${encodedUrlKey}"`, body: `<div class="proxy-prompt-controls">
          <label class="proxy-scope-toggle">
            <span class="field-label">scope:</span>
            <select class="proxy-scope-select" id="proxy-scope-select">
              <option value="read">read-only</option>
              <option value="readWrite">read-write</option>
              <option value="readWriteDispatch">read-write + dispatch</option>
            </select>
          </label>
          <button class="btn--quiet btn--green" id="proxy-generate-btn">generate &amp; copy</button>
          <span class="proxy-prompt-feedback" id="proxy-generate-feedback"></span>
        </div>
        ${renderSurface({ as: 'pre', variant: 'inset', className: 'proxy-prompt-output', attrs: 'id="proxy-prompt-output"', body: 'Click "generate &amp; copy" to create a token and prompt' })}` })}` })}

    ${renderSection({ boxed: true, className: 'proxy-section', titleClass: 'section-header proxy-section-header', title: 'Keys', body: `<p class="proxy-hint" data-testid="proxy-newkey-link-row">Copying the prompt above makes a short-lived key each time. To make a key by hand (read, or read and update, for ${KEY_LIFETIMES.handDays} days), use <a href="${escapeHtml(settingsAreaUrl(urlKey, 'agent-access'))}" data-testid="proxy-newkey-link">${escapeHtml(NEW_KEY_PLACE)} \u203A</a>, the one place keys are made by hand.</p>
      <p class="proxy-hint" data-testid="proxy-keys-link-row">Every agent key for this workspace, with its expiry, last use and Revoke, is in one list: <a href="${escapeHtml(settingsAreaUrl(urlKey, 'agent-access'))}" data-testid="proxy-keys-link">Settings › Agent access \u203A</a>. Simple Dispatcher and Claude Code runner keys are in <a href="${escapeHtml(settingsAreaUrl(urlKey, 'taking-work'))}" data-testid="proxy-taking-work-link">Settings › Taking work \u203A</a>.</p>` })}



    ${renderSection({ boxed: true, className: 'proxy-section', titleClass: 'section-header proxy-section-header', title: 'Examples', body: `<div class="proxy-examples">
        <div class="proxy-example">
          <div class="proxy-example-label">List teams:</div>
          <code class="proxy-example-code">curl -H "Authorization: Bearer TOKEN" ${escapeHtml(`${options.baseUrl || ''}/api/proxy/teams`)}</code>
        </div>
        <div class="proxy-example">
          <div class="proxy-example-label">Search issues:</div>
          <code class="proxy-example-code">curl -H "Authorization: Bearer TOKEN" "${escapeHtml(`${options.baseUrl || ''}/api/proxy/search?q=bug`)}"</code>
        </div>
        <div class="proxy-example">
          <div class="proxy-example-label">Get issue detail:</div>
          <code class="proxy-example-code">curl -H "Authorization: Bearer TOKEN" ${escapeHtml(`${options.baseUrl || ''}/api/proxy/issues/ABC-123`)}</code>
        </div>
        <div class="proxy-example">
          <div class="proxy-example-label">Agent instructions:</div>
          <code class="proxy-example-code">curl -H "Authorization: Bearer TOKEN" ${escapeHtml(`${options.baseUrl || ''}/api/proxy/instructions`)}</code>
        </div>
      </div>` })}

    ${renderSection({ boxed: true, className: 'proxy-section proxy-health-section', titleClass: 'section-header proxy-section-header', title: 'Credential Health', body: `<p class="proxy-hint">A token that keeps succeeding on workspace-free calls while its workspace-scoped calls report <code>token_ownerless</code> is dead as a workspace credential — re-issue it.</p>
      <div class="proxy-health-panel" id="proxy-health-panel" data-url-key="${encodedUrlKey}">
        <div class="proxy-health-loading">Loading credential health...</div>
      </div>` })}

    ${renderSection({ boxed: true, className: 'proxy-section', titleClass: 'section-header proxy-section-header', title: 'Event Log <button class="btn--quiet proxy-events-refresh">refresh</button>', body: `<details class="proxy-collapsible" id="proxy-events-collapsible">
        <summary class="proxy-collapsible-summary">
          <span class="proxy-collapsible-label">recent events</span>
          <span class="proxy-collapsible-count" id="proxy-events-count"></span>
        </summary>
        <div class="proxy-events-list" data-url-key="${encodedUrlKey}">
          <div class="proxy-events-loading">Loading events...</div>
        </div>
        <div class="proxy-events-pager" id="proxy-events-pager" hidden>
          <button class="btn--quiet proxy-events-prev" type="button">prev</button>
          <span class="proxy-events-pager-info"></span>
          <button class="btn--quiet proxy-events-next" type="button">next</button>
        </div>
      </details>` })}`
  });
}
