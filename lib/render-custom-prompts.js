// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Custom Prompts Page Renderer
 *
 * Generates HTML for the /prompts/custom page.
 * Allows users to create, edit, and delete their own prompt templates.
 */

import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { renderSection } from './components/section.js';
import { renderCard } from './components/card.js';
import { renderEmptyState } from './components/empty-state.js';

/**
 * Render a single custom prompt card
 * @param {Object} prompt - Custom prompt object
 * @returns {string} HTML for prompt card
 */
function renderPromptCard(prompt) {
  const charCount = prompt.template.length;
  // Migrated onto the canonical `card` component (LIN-468). The markup is kept
  // byte-identical to the client-side renderer in public/custom-prompts.js so
  // server-rendered and live-inserted cards converge. `.custom-prompt-card` /
  // `.custom-prompt-header` survive as no-style E2E/JS hooks alongside
  // `.card` / `.card-header`.
  return renderCard({
    className: 'custom-prompt-card',
    attrs: `data-prompt-id="${escapeHtml(prompt.id)}"`,
    body: `<div class="card-header custom-prompt-header">
        <span class="custom-prompt-name">${escapeHtml(prompt.name)}</span>
        <span class="prompt-chars">${charCount.toLocaleString()} chars</span>
      </div>
      <pre class="custom-prompt-preview">${escapeHtml(prompt.template)}</pre>
      <div class="custom-prompt-actions">
        <button class="action-btn save custom-prompt-edit-btn" data-prompt-id="${escapeHtml(prompt.id)}">edit</button>
        <button class="action-btn disconnect custom-prompt-delete-btn" data-prompt-id="${escapeHtml(prompt.id)}">delete</button>
      </div>`
  });
}

/**
 * Render the editor form (used for both create and edit)
 * @returns {string} HTML for editor section
 */
function renderEditor() {
  return `
    <div class="custom-prompt-editor" hidden>
      <div class="editor-field">
        <label class="editor-label" for="prompt-name">Name:</label>
        <input type="text" id="prompt-name" class="custom-prompt-name-input" maxlength="50" placeholder="e.g. Quick Analysis">
      </div>
      <div class="editor-field">
        <label class="editor-label" for="prompt-template">Template:</label>
        <textarea id="prompt-template" class="custom-prompt-template-input" rows="8" placeholder="Write your prompt template here. Use {{title}}, {{identifier}}, etc."></textarea>
        <span class="editor-char-count">0 chars</span>
      </div>
      <details class="variable-reference">
        <summary>Available variables</summary>
        <div class="variable-list">
          <div class="variable-item"><code>{{title}}</code> <span class="variable-desc">Issue title</span></div>
          <div class="variable-item"><code>{{identifier}}</code> <span class="variable-desc">Issue ID (e.g. LIN-99)</span></div>
          <div class="variable-item"><code>{{description}}</code> <span class="variable-desc">Issue description</span></div>
          <div class="variable-item"><code>{{status}}</code> <span class="variable-desc">Current workflow state</span></div>
          <div class="variable-item"><code>{{labels}}</code> <span class="variable-desc">Comma-separated labels</span></div>
          <div class="variable-item"><code>{{project}}</code> <span class="variable-desc">Project name</span></div>
          <div class="variable-item"><code>{{children}}</code> <span class="variable-desc">Formatted subtask list</span></div>
          <div class="variable-item"><code>{{comments}}</code> <span class="variable-desc">Formatted comment history</span></div>
        </div>
      </details>
      <div class="editor-actions">
        <button class="action-btn save custom-prompt-save-btn" disabled>save</button>
        <button class="action-btn custom-prompt-cancel-btn">cancel</button>
      </div>
    </div>`;
}

/**
 * Renders the custom prompts page.
 *
 * @param {Object} options - Page options
 * @param {Array} options.customPrompts - User's custom prompts
 * @param {Object} options.deployInfo - Deploy info
 * @param {string} options.urlKey - Current workspace URL key
 * @param {string} options.openRouterSource - OpenRouter source
 * @param {Array} options.workspaces - Connected workspaces
 * @param {Object} options.featureFlags - Feature flags
 * @returns {string} Complete HTML document
 */
export function renderCustomPromptsPage(options = {}) {
  // LIN-4759: the frame names the workspace (workspaceLabel, from the session's list); a caller passes no name. A caller
  // still passing one first would shift its options into this slot, so it fails here instead of rendering a blank page.
  if (typeof options === 'string') throw new TypeError('renderCustomPromptsPage(options): the workspace name is not an argument (LIN-4759)');
  const { customPrompts = [], deployInfo = {}, urlKey = null, openRouterSource = null, workspaces = [], featureFlags = {} } = options;

  const promptCardsHtml = customPrompts.length > 0
    ? customPrompts.map(renderPromptCard).join('')
    : renderEmptyState({ className: 'custom-prompts-empty', text: 'No custom prompts yet. Create one to get started.' });

  const editorHtml = renderEditor();

  // LIN-4565 (LIN-4342 piece 4): the page sits in the frame as Custom prompts, drilled in under Prompts (lib/places.js):
  // Prompts is lit and "← Prompts" is the way back. Its name is the h1, the band and the tab.
  return renderFrame({
    place: 'custom-prompts',
    subtitle: 'Create your own prompt templates with variable substitution',
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    stylesheets: ['/style.css', '/common-actions.css', '/custom-prompts.css'],
    scripts: ['/common.js', { module: '/app.js' }, '/custom-prompts.js'],
    content: `    ${renderSection({ body: `<div class="custom-prompts-toolbar">
        <button class="action-btn save custom-prompt-new-btn">+ new prompt</button>
        <span class="custom-prompts-count">${customPrompts.length} / 20</span>
      </div>

      ${editorHtml}

      <div class="custom-prompts-list" data-url-key="${escapeHtml(urlKey)}">
        ${promptCardsHtml}
      </div>` })}`
  });
}
