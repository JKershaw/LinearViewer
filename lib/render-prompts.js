// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Prompts Page Renderer
 *
 * Generates HTML for the standalone /prompts page.
 * Displays all prompt templates organized by category.
 * Maintains the CLI aesthetic while providing prompts functionality.
 */

import { computePromptsData } from './audit.js';
import { CATEGORY_DISPLAY_ORDER } from './prompt-templates.js';
import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { renderSection } from './components/section.js';
import { renderCard } from './components/card.js';

/**
 * Render a single prompt template card
 * @param {Object} template - Template data
 * @returns {string} HTML for template card
 */
export function renderTemplateCard(template) {
  // The stage's self-description, as the stage selector reads it (LIN-3300).
  const aiHintHtml = template.route ? `
      <div class="prompt-ai-hint">
        <div class="ai-hint-row"><span class="ai-hint-label">When:</span> ${escapeHtml(template.route.when)}</div>
        <div class="ai-hint-row"><span class="ai-hint-label">Not when:</span> ${escapeHtml(template.route.whenNot)}</div>${template.route.requires ? `
        <div class="ai-hint-row"><span class="ai-hint-label">Requires:</span> ${escapeHtml(template.route.requires)}</div>` : ''}
      </div>` : '';

  const signalsHtml = template.completionSignals ? `
      <div class="prompt-signals">
        <div class="signals-core"><span class="signals-label">Core outcome:</span> ${escapeHtml(template.completionSignals.coreOutcome)}</div>
        <div class="signals-list">
          <span class="signals-label">Signals:</span>
          <ul>${template.completionSignals.signals.map(s => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
        </div>
        ${template.completionSignals.readinessCheck ? `<div class="signals-readiness"><span class="signals-label">Readiness:</span> ${escapeHtml(template.completionSignals.readinessCheck)}</div>` : ''}
      </div>` : '';

  // Migrated onto the canonical `card` component (LIN-468): the wrapper gains
  // `.card` chrome, `.prompt-card` survives as a no-style E2E/JS hook, and the
  // header converges onto `.card-header` while keeping `.prompt-header` as a
  // hook. Pill/meta children (`.prompt-label`, `.prompt-chars`) are untouched —
  // their styling is LIN-465's.
  return renderCard({
    className: 'prompt-card',
    body: `<div class="card-header prompt-header">
        <span class="prompt-name">${escapeHtml(template.name)}</span>
        <span class="prompt-label">${escapeHtml(template.key)}</span>
        <span class="prompt-chars">${escapeHtml(template.charCount.toLocaleString())} chars</span>
      </div>
      <div class="prompt-description">${escapeHtml(template.description)}</div>
      ${aiHintHtml}
      ${signalsHtml}
      <details class="prompt-details">
        <summary>View prompt template</summary>
        <pre class="prompt-text">${escapeHtml(template.generatedPrompt)}</pre>
      </details>`
  });
}

/**
 * Render templates grouped by category
 * @param {Array} templates - Array of template objects
 * @returns {string} HTML for all template groups
 */
export function renderTemplatesByCategory(templates) {
  // Group templates by category
  const byCategory = {};
  for (const template of templates) {
    const cat = template.categoryDisplay || 'Other';
    if (!byCategory[cat]) {
      byCategory[cat] = [];
    }
    byCategory[cat].push(template);
  }

  // Render each category in defined order
  const sections = [];

  for (const category of CATEGORY_DISPLAY_ORDER) {
    const categoryTemplates = byCategory[category];
    if (!categoryTemplates || categoryTemplates.length === 0) continue;

    sections.push(`
      <div class="prompt-category">
        <h3 class="category-header">${escapeHtml(category)} <span class="category-count">(${categoryTemplates.length})</span></h3>
        <div class="category-templates">
          ${categoryTemplates.map(renderTemplateCard).join('')}
        </div>
      </div>`);
  }

  return sections.join('');
}

/**
 * Render the stage-router section (the routing prompt, rendered from sample data)
 * @param {string} metaPrompt - The rendered routing prompt
 * @param {number} charCount - Character count
 * @returns {string} HTML for the stage-router section
 */
function renderMetaPrompt(metaPrompt, charCount) {
  return renderSection({ className: 'meta-prompt-section', titleVariant: 'ruled', title: 'Stage Router', body: `<p class="section-description">The routing prompt the AI reads to choose a stage; code then assembles that stage's prompt from the templates above. Rendered here from sample data.</p>
      <div class="meta-prompt-stats">
        <span class="stat">${escapeHtml(charCount.toLocaleString())} chars</span>
      </div>
      <details class="prompt-details">
        <summary>View routing prompt</summary>
        <pre class="prompt-text meta-prompt-text">${escapeHtml(metaPrompt)}</pre>
      </details>` });
}

/**
 * Options for renderPromptsPage
 * @typedef {Object} PromptsPageOptions
 * @property {Object} [deployInfo] - Deploy information (see lib/deploy-info.js)
 * @property {string} [deployInfo.version] - DEPLOY_VERSION
 * @property {string} [deployInfo.createdAt] - DEPLOY_CREATED_AT (ISO-8601)
 * @property {string} [deployInfo.commit] - DEPLOY_COMMIT / RAILWAY_GIT_COMMIT_SHA
 * @property {string} [urlKey] - Current workspace URL key for generating links
 * @property {'oauth'|'env'|null} [openRouterSource] - Source of OpenRouter API key
 * @property {import('./workspace.js').Workspace[]} [workspaces] - Array of connected workspaces
 */

/**
 * Renders the prompts page.
 *
 * @param {PromptsPageOptions} [options] - Optional settings
 * @returns {string} Complete HTML document
 */
export function renderPromptsPage(options = {}) {
  // LIN-4759: the frame names the workspace (workspaceLabel, from the session's list); a caller passes no name. A caller
  // still passing one first would shift its options into this slot, so it fails here instead of rendering a blank page.
  if (typeof options === 'string') throw new TypeError('renderPromptsPage(options): the workspace name is not an argument (LIN-4759)');
  const { deployInfo = {}, urlKey = null, openRouterSource = null, workspaces = [], featureFlags = {} } = options;

  // Get prompts data
  const promptsData = computePromptsData();

  // Render template sections
  const templatesHtml = renderTemplatesByCategory(promptsData.templates);
  const metaPromptHtml = renderMetaPrompt(promptsData.metaPrompt, promptsData.metaPromptCharCount);

  // LIN-4565 (LIN-4342 piece 4): the page sits in the frame as the place Prompts; its name is the h1, the band and the tab.
  return renderFrame({
    place: 'prompts',
    subtitle: 'Prompt templates for AI-assisted task workflows',
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    stylesheets: ['/style.css', '/prompts.css'],
    scripts: ['/common.js', { module: '/app.js' }],
    content: `    <section class="prompts-summary">
      <div class="summary-stats">
        <span class="stat"><strong>${promptsData.templateCount}</strong> templates</span>
        <span class="stat-separator">·</span>
        <span class="stat"><strong>${escapeHtml(promptsData.totalCharCount.toLocaleString())}</strong> total chars</span>
        <span class="stat-separator">·</span>
        <a href="/workspace/${encodeURIComponent(urlKey)}/prompts/custom" class="stat-link">custom prompts →</a>
      </div>
    </section>

    ${renderSection({ className: 'templates-section', titleVariant: 'ruled', title: 'Templates by Category', body: `${templatesHtml}` })}

    ${metaPromptHtml}`
  });
}
