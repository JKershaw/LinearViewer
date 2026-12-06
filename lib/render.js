// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// Home page renderer (projects / In Progress / Recent activity) and the lazy
// issue-details fragment.
//
// Shape: `renderPage` resolves one per-render context (`ctx`: provider, ui,
// flags, urlKey, landing mode, the shared top-task holder) and hands it to the
// three section renderers; `renderNodeHtml` recurses over issue trees with only
// the per-node facts (`section`, `parentId`, `projectName`) as extra arguments.
// `renderDetailsContent` is the independent lazy fragment (`/api/detail`), built
// from small single-purpose row builders.
// =============================================================================

/**
 * @typedef {import('./tree.js').ProjectTree} ProjectTree
 * @typedef {import('./tree.js').InProgressTree} InProgressTree
 * @typedef {import('./tree.js').TreeNode} TreeNode
 * @typedef {import('./tree.js').InProgressTreeNode} InProgressTreeNode
 * @typedef {import('./tree.js').Issue} Issue
 * @typedef {import('./workspace.js').Workspace} Workspace
 */

import { getPromptLabels } from './prompt-templates.js'
import { HALT_MODES } from './workspace-halt.js'
import { getStateDisplay } from './providers/state-map.js'
import { getProvider, getProviderForWorkspace } from './providers/registry.js'
import { issueSource, PRIORITY_LABELS } from './providers/models.js'
import { PERIODICALS_PROJECT_ID, nodeKey } from './tree.js'
import { periodicalPromptName } from './periodicals.js'
import { orderInProgress, buildInProgressCountParts } from './task-board-view.js'
import { escapeHtml } from './utils/html.js'
import { settingsAreaUrl } from './settings-areas.js'
import { collectTaskImages } from './task-attachments.js'
import { taskPageHref, sourceQuery } from './task-page-href.js'
import { renderWaitingSection } from './waiting-section.js'
import { buildPromptOpts } from './render-prompt-opts.js'
import { renderFilterLine } from './components/navbar.js'
import { renderFrame, renderPublicFrame, proxyActiveAttr } from './components/frame.js'
import { renderButton } from './components/button.js'
import { renderReadNotice } from './components/read-notice.js'
import { renderStatusPill } from './components/status-pill.js'
import { renderSection } from './components/section.js'
import { renderRunnerLink } from './components/runner-link.js'
import { stageLabel } from './run-view.js'
import { needsAPerson } from './task-state.js'

// Standalone page renderers live in render-pages.js; re-exported as the same function objects.
export { renderLoginPage, renderErrorPage, renderUpstreamAwareErrorPage, renderWorkspaceNotFoundPage, renderOpenRouterConsentPage } from './render-pages.js'

// Labels that drive prompt buttons; every other label is shown as plain text in Details.
const PROMPT_LABELS = new Set(getPromptLabels())

// LIN-177 S3: capability-aware rendering. The active workspace's provider drives
// display strings and affordances. `getProviderForWorkspace` falls back to Linear
// for legacy workspaces and the landing page; `DEFAULT_UI` is the final
// Linear-equivalent backstop when no provider resolves at all (a unit test with an
// empty registry), keeping capability gates open rather than blanking the UI.
const DEFAULT_UI = { write: true, comments: true, estimates: true, subtasks: true, attachments: true, displayName: 'Linear' }

function uiOf(provider) {
  return provider?.ui || DEFAULT_UI
}

// One priority vocabulary shared by the task-edit and task-create pages
// (LIN-1565/LIN-1973) and the feedback route's priority text-fold (LIN-1557): a
// forked copy would drift the moment the 0-4 scale changed. The names live once
// in lib/providers/models.js (`PRIORITY_LABELS`, LIN-4641); this is that list.
export const PRIORITY_OPTION_LABELS = PRIORITY_LABELS

export function priorityOptionsHtml(selected) {
  const sel = Number(selected)
  return PRIORITY_OPTION_LABELS
    .map((label, value) => `<option value="${value}"${value === sel ? ' selected' : ''}>${label}</option>`)
    .join('')
}

// Linear hosts the LIN-156 `/api/image` relay serves (its SSRF allowlist); keep
// in sync with that endpoint's `allowedHosts`.
const LINEAR_IMAGE_HOSTS = new Set(['uploads.linear.app', 'cdn.linear.app', 'linear.app'])

// LIN-652: the browser `src` for an attachment image. Linear-hosted URLs need the
// session-auth relay (the browser can't send Linear's Bearer token); everything
// else is publicly fetchable and passes through. Mirrors public/app.js's
// description-image rewrite so both surfaces agree on what is proxied.
function imageRelaySrc(url, urlKey) {
  try {
    if (LINEAR_IMAGE_HOSTS.has(new URL(url).hostname)) {
      return `/workspace/${encodeURIComponent(urlKey)}/api/image?url=${encodeURIComponent(url)}`
    }
  } catch {
    // Non-absolute / unparseable URL: leave as-is rather than guess.
  }
  return url
}

// =============================================================================
// Dates
// =============================================================================

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Local time on purpose: the unit tests assume the UTC the CI runs in.
function formatDate(dateStr) {
  if (!dateStr) return ''
  const date = new Date(dateStr)
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`
}

/** A `YYYY-MM-DD` day as `D Mon YYYY` (UTC, no zero pad): `2026-03-03` is `3 Mar 2026`. (LIN-3732) */
export function formatDayKey(day) {
  const [year, month, date] = day.split('-').map(Number)
  return `${date} ${MONTHS[month - 1]} ${year}`
}

/** Days a future time is still given as a relative count ("in 89d"), then a date. (LIN-3890) */
const FUTURE_RELATIVE_MAX_DAYS = 120

/**
 * Relative time ("2h ago", "yesterday"); a plain date from 7 days on. A future
 * time reads "in 5m", "in 3h", "in 2d" up to FUTURE_RELATIVE_MAX_DAYS (so a 90-day
 * key expiry reads "in 89d"), then a date. `now` is injectable for tests.
 * (LIN-3890: one formatter for Settings, not a second copy.)
 */
export function formatRelativeTime(dateStr, now = Date.now()) {
  if (!dateStr) return ''
  const diffMs = now - new Date(dateStr)
  if (diffMs < 0) return formatFutureTime(-diffMs, dateStr)
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)

  if (diffMins < 1) return 'just now'
  if (diffMins < 60) return `${diffMins}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  if (diffDays === 1) return 'yesterday'
  if (diffDays < 7) return `${diffDays}d ago`
  return formatDate(dateStr)
}

function formatFutureTime(untilMs, dateStr) {
  const mins = Math.floor(untilMs / 60000)
  const hours = Math.floor(untilMs / 3600000)
  const days = Math.floor(untilMs / 86400000)
  if (days > FUTURE_RELATIVE_MAX_DAYS) return formatDate(dateStr)
  if (mins < 60) return `in ${Math.max(1, mins)}m`
  if (hours < 24) return `in ${hours}h`
  return `in ${Math.max(1, days)}d`
}

// =============================================================================
// Prompt container (landing "Setup Prompt" and Periodicals rows)
// =============================================================================

/**
 * Dispatch disclosure placeholder: public/common.js initDispatchDisclosures()
 * replaces these divs with the shared window.renderDispatchDisclosure() (LIN-1137).
 */
function renderDispatchDisclosurePlaceholder(idPrefix, isLocalhost) {
  return `<div class="dispatch-disclosure-placeholder" data-disclosure-prefix="${escapeHtml(idPrefix)}" data-localhost="${escapeHtml(isLocalhost ? 'true' : '')}"></div>`
}

/**
 * @param {Object} options
 * @param {string} [options.name] - header text
 * @param {string} [options.content] - body, already escaped; empty hides the container
 * @param {string} [options.urlKey] - stamped as `data-url-key`
 * @param {boolean} [options.dispatchEnabled] - add the dispatch disclosure (needs `optionsId`)
 * @param {boolean} [options.isLocalhost] - localhost-only dispatch target
 * @param {string} [options.kind] - fixed dispatch kind (e.g. 'periodical') instead of deriving it from the name
 * @param {string} [options.periodicalId] - registry template id (LIN-1825), forwarded on dispatch
 * @param {string} [options.optionsId] - disclosure id for rows with no issue id
 * @param {boolean} [options.proxyForce] - make dispatch send `proxyForce:true` (LIN-1279)
 */
function renderPromptContainer({ name = '', content = '', urlKey = '', dispatchEnabled = false, isLocalhost = false, kind = '', periodicalId = '', optionsId = '', proxyForce = false } = {}) {
  const hiddenClass = content ? '' : ' hidden'
  const urlKeyAttr = urlKey ? ` data-url-key="${escapeHtml(urlKey)}"` : ''
  const kindAttr = kind ? ` data-kind="${escapeHtml(kind)}"` : ''
  const periodicalIdAttr = periodicalId ? ` data-periodical-id="${escapeHtml(periodicalId)}"` : ''
  // The Mint + Autopilot periodical's prompt REQUIRES the proxy (its tail calls the
  // kickoff endpoint), so dispatch attaches proxy context regardless of +proxy.
  const proxyForceAttr = proxyForce ? ' data-proxy-force="true"' : ''
  const disclosure = dispatchEnabled ? renderDispatchDisclosurePlaceholder(optionsId, isLocalhost) : ''
  const actions = `${disclosure}<button class="prompt-copy">copy</button><button class="prompt-download" title="Download prompt as a .md file">download</button>`

  return `<div class="prompt-container${hiddenClass}"${urlKeyAttr}${kindAttr}${periodicalIdAttr}${proxyForceAttr}><div class="prompt-header"><span class="prompt-name">${escapeHtml(name)}</span><div class="prompt-actions">${actions}</div></div><div class="prompt-text">${content}</div></div>`
}

// =============================================================================
// Page
// =============================================================================

/**
 * @typedef {Object} RenderPageOptions
 * @property {boolean} [isLanding] - landing mode: no prompts, nav or lazy details
 * @property {Array} [teams] - team selector entries
 * @property {string|null} [selectedTeamId]
 * @property {string[]} [availableAssignees] - assignee selector names (dashboard-only, LIN-2529)
 * @property {string|null} [selectedAssignee] - 'all', 'me' or a literal name
 * @property {boolean} [canFilterByMe] - render the `me` row (server.js canFilterByMeFor; LIN-4644)
 * @property {Workspace[]} [workspaces]
 * @property {Workspace|null} [workspace] - the route's resolved workspace (req.workspace); absent on landing
 * @property {'oauth'|'env'|'free'|null} [openRouterSource]
 * @property {string|null} [urlKey] - active workspace key (from the URL; multi-tab)
 * @property {Object} [deployInfo] - see lib/deploy-info.js
 * @property {Object} [featureFlags]
 * @property {Array} [customPrompts]
 * @property {string|null} [setupNotice]
 * @property {boolean} [isLocalhost]
 * @property {boolean} [showSource] - per-task source badge (workspace merges >1 provider, LIN-544)
 * @property {boolean} [truncated] - a source's read was cut short or partly failed (LIN-2006)
 * @property {string[]} [cappedTiers] - LIN-4658: the lists cut at their limit, named by the notice
 * @property {string[]|null} [failedTiers] - LIN-4658: the lists that did not load; null when a cut source gave no reason
 * @property {Array<{provider: string, scope: string}>} [degradedSources] - LIN-3774: secondary sources that failed to load; the board renders without them plus a notice
 * @property {string|null} [topTaskId] - LIN-2944 P1: the ordering pipeline's front card (`nodeKey`)
 * @property {string[]} [topTaskWhy] - its `why` reasons (empty = no reason line)
 * @property {Object<string, Object>} [rowData] - LIN-4016: per row (node key), its decision record (`rowRecordOf`): the gathered action, the copy-first step and the tracker word
 * @property {boolean} [topTaskOnboarding] - seed-only workspace hint
 * @property {boolean} [proxyDefault] - account's +proxy default (unset means ON)
 * @property {boolean} [copyFirstCard] - LIN-3833: show the copy-first card (no runner, not yet dismissed)
 * @property {{mode: string}|null} [halt] - LIN-4115: the workspace halt as `readHaltForPoll` returns it; the banner draws only for a mode in HALT_MODES
 * @property {'home'|'backlog'} [pageMode] - LIN-4119: which page this is. `home` (default) draws the In Progress and Recent
 *   regions, the Home-only notices and the project sections. `backlog` draws only the project sections, under its own title.
 */

// LIN-4115: the banner's word for each halt mode, keyed off HALT_MODES. A mode with no word draws no banner.
const HALT_BANNER_WORD = { pause: 'paused', stop: 'stopped' }

/**
 * LIN-4115: Home's halt banner, above the onboarding hint. The owner gets a link to Dispatch; anyone else reads the
 * same sentence as plain text. Owner is the Dispatch page's rule (lib/render-dispatch.js), decided by the caller.
 * Returns '' when no halt is in force.
 * @param {{mode: string}|null} halt
 * @param {{urlKey: string|null, isOwner: boolean}} opts
 * @returns {string}
 */
function renderHomeHaltBanner(halt, { urlKey, isOwner }) {
  const mode = halt?.mode
  const word = HALT_MODES.includes(mode) ? HALT_BANNER_WORD[mode] : undefined
  if (!word) return ''
  const dispatch = isOwner && urlKey
    ? `<a href="${escapeHtml(`/workspace/${urlKey}/dispatch`)}" data-testid="home-halt-dispatch-link">Dispatch ›</a>`
    : 'Dispatch ›'
  return `<div class="home-halt-banner" role="status" data-testid="home-halt-banner" data-halt-banner-mode="${escapeHtml(mode)}">Runs are ${word} · cleared on ${dispatch}</div>`
}

/**
 * LIN-3826: what a reader can do about a secondary source that didn't load, in words that name a control
 * Settings › Sources really has. "Reconnect" named none: a source row offers Make active, Test connection and
 * Remove, and Add refuses a second source of a kind (`sameKindSourceBound`, LIN-3334), so a dropped source
 * cannot be re-linked in place. A legacy secondary (no `connectionId`) is never renewed while it is not active
 * (LIN-3790; whether LIN-2150's migration takes it in is undecided), so the advice must actually change something:
 * - a provider whose add binds back onto THIS workspace (GitHub, Jira): remove it and add it
 *   again. The add then sees no prior binding and, with `CONNECTION_BACKED_WRITES` on, writes a connection-backed
 *   binding that renews itself (`convertToConnectionBacked`; pinned by
 *   tests/unit/lin-3826-legacy-secondary-remedy.test.js). It also fixes a revoked installation or a Basic token.
 * - a provider whose add makes a separate workspace (`addProvider.createsWorkspace`, Linear), or one Settings cannot
 *   add at all: remove-and-add would lose the source from this workspace, so make it the active source, which renews
 *   it while it is active. That is not lasting, and the copy does not claim it is.
 * The choice is the provider's own declared fact, never a list of names here. "Settings can add it" reads the same
 * declared facts `addSourceRow` (lib/render-settings.js) lists a row by: an `addProvider`, not `blockedBy`. Its
 * server-config gate (`configPredicate`, GitHub's App) is not read here: a GitHub source exists only on a server with
 * the App, and that row's own gate is the threaded `githubEnabled`, which this page does not carry.
 * @param {string} provider - raw provider key
 * @param {string} label - the escaped display name
 * @param {string} href - the Settings › Sources URL
 * @returns {{kind: 'remove-and-add'|'make-active', html: string}}
 */
export function sourceNoticeRemedy(provider, label, href) {
  const link = (words) => `<a href="${escapeHtml(href)}" data-testid="dashboard-source-notice-settings">${words}</a>`
  const add = getProvider(provider)?.addProvider
  if (!add || add.blockedBy || add.createsWorkspace === true) {
    return { kind: 'make-active', html: `${link(`make ${label} the active source`)} in Settings, which renews it while it is active.` }
  }
  return { kind: 'remove-and-add', html: `${link(`remove ${label}`)} in Settings and add it again.` }
}

/**
 * LIN-4120: Home's one link to the backlog, in the place the Projects region held. Home draws no project section; the
 * backlog page draws them all. Home's `assignee` filter carries over as `?assignee=` (the team is held in the session and
 * the backlog reads it there; since LIN-4643 the backlog would also restore the remembered assignee from a bare link).
 * `selectedAssignee` is the one the page applied, so a stale `?assignee=` is not carried.
 * @param {{urlKey: string|null, selectedAssignee: string|null}} opts
 * @returns {string}
 */
function renderHomeBacklogLink({ urlKey, selectedAssignee }) {
  const assignee = selectedAssignee && selectedAssignee !== 'all' ? `?assignee=${encodeURIComponent(selectedAssignee)}` : ''
  const href = `/workspace/${encodeURIComponent(urlKey || '')}/backlog${assignee}`
  return `<p class="home-backlog" data-testid="home-backlog"><a href="${escapeHtml(href)}" data-testid="home-backlog-link">Backlog ›</a></p>`
}

/**
 * Render the full Home document.
 * @param {ProjectTree[]} projectTrees
 * @param {InProgressTree[]} inProgressTrees
 * @param {import('./tree.js').RecentActivityTree[]} recentActivityTrees
 * @param {string} organizationName
 * @param {RenderPageOptions} options
 * @returns {string}
 */
export function renderPage(projectTrees, inProgressTrees = [], recentActivityTrees = [], organizationName = 'Projects', options = {}) {
  const { isLanding = false, teams = [], selectedTeamId = null, availableAssignees = [], selectedAssignee = null, canFilterByMe = false, workspaces = [], workspace, openRouterSource = null, urlKey = null, deployInfo = {}, featureFlags = {}, customPrompts = [], setupNotice = null, isLocalhost = false, showSource = false, truncated = false, cappedTiers = [], failedTiers = null, degradedSources = [], topTaskId = null, topTaskWhy = [], rowData = {}, topTaskOnboarding = false, proxyDefault = true, rowStates = null, rulingCount = 0, copyFirstCard = false, filledRung = 'next-step', halt = null, pageMode = 'home', homeView = null, homeShell = false } = options

  // LIN-4119: the backlog page is Home's project sections alone. Every page-mode split below reads this one flag.
  const isBacklog = pageMode === 'backlog'
  // LIN-4120: Home (not the landing, not the backlog) draws no project sections; its Projects region is one link.
  const isHome = !isLanding && !isBacklog
  const provider = getProviderForWorkspace(workspace)

  // LIN-2944 P1 F3: the ordering pipeline's front card is marked once on Home,
  // wherever its row renders (In Progress, Recent, or a project tree: an unstarted
  // blocker can be the top task). This mutable holder dedupes the same issue's two
  // appearances (LIN-732) into one mark; an empty `why` still marks the row.
  const topTask = (!isLanding && !isBacklog && topTaskId) ? { key: topTaskId, why: topTaskWhy || [], marked: false } : null
  // LIN-3833: the In Progress row states (task-page-loader's buildRowStates), or null for a page with none.
  // LIN-4114: the waiting tasks kept as context rows (no card, no state words).
  const ctx = { isLanding, urlKey, provider, ui: uiOf(provider), featureFlags, isLocalhost, showSource, topTask, rowStates, rulingCount, waitingContextIds: new Set(homeView?.waiting?.contextIds ?? []) }

  // Order matters: the first matching row in page order takes the top-task mark.
  // LIN-4119: the backlog page draws no Running or Up next region; its project sections are the whole page.
  // LIN-4113: Home's desk. `homeView` (lib/home-view.js) carries the recent rows Home draws and Up next, already deduped
  // and capped; render draws them and computes nothing. A caller without `homeView` keeps the old call shape: every
  // recent row, no Up next.
  const recentDesk = homeView?.recent ?? { nodes: recentActivityTrees.flatMap(({ roots }) => roots), remaining: 0 }
  const upNextDesk = homeView?.upNext ?? []
  // LIN-4114: Waiting on you is the first desk section, one card per open ruling, owner only (a member gets no section).
  const waitingHtml = isHome
    ? renderWaitingSection(homeView?.waiting, { urlKey, owner: featureFlags?.owner === true })
    : ''
  const runningHtml = isBacklog ? '' : renderRunningSection(inProgressTrees, recentDesk, ctx)
  const upNextHtml = isHome ? renderUpNextSection(upNextDesk, ctx) : ''
  const projectsHtml = isHome ? '' : projectTrees.map(tree => renderProject(tree, ctx)).join('\n')

  // LIN-4563 (LIN-4342 piece 2): page filters are not navigation. The team and assignee selectors sit in the frame's
  // filter line at the top of <main> (renderFilterLine keeps the old bar's selector markup; public/common.js
  // initFilterLine drives it). The assignee selector stays gated on Home and /backlog inside renderFilterLine (LIN-4119).
  // LIN-4707: the shell has no teams or assignees yet (they come from the tracker read), so it draws an empty slot the fill
  // replaces with the full page's filter line (public/app.js applyHomeFill).
  const shell = isHome && homeShell
  const filtersHtml = shell
    ? '<div class="home-region" data-home-region="filters" hidden></div>'
    : !isLanding
      ? renderFilterLine({ currentPage: isBacklog ? 'backlog' : 'projects', urlKey, teams, selectedTeamId, assignees: availableAssignees, selectedAssignee, canFilterByMe })
      : ''
  // The landing (no workspace) is named by the read's organization; a workspace page is named by the frame (LIN-4759).
  const landingTitle = workspace?.name || organizationName

  // LIN-2944 P3: body flag ProxyToggle (common.js) reads. Landing omits
  // data-proxy-active. (LIN-3849: the proxy-switch attribute is gone, key tools are always on.)
  const bodyAttrs = !isLanding ? proxyActiveAttr(proxyDefault) : ''

  // LIN-2944 P1: page options for the shared opened-task component, mirroring
  // Swipe's `__SWIPE_DATA__`. Landing has no prompt UI and emits nothing.
  // LIN-4010: Home's "Another step" names each step by its stage word (Build, not the template's "implement"). Only
  // Home's opts carry it: Swipe's embedded opts keep their bytes.
  const homePromptOpts = isLanding ? null : (() => {
    const base = buildPromptOpts({ openRouterSource, featureFlags, customPrompts, isLocalhost })
    const stageWords = Object.fromEntries(Object.keys(base.promptMeta).map((kind) => [kind, stageLabel(kind)]))
    // LIN-4104 D2: the filled run button, read once per page load (readFilledRung).
    return { ...base, stageWords, filledRung }
  })()
  const promptOpts = isLanding ? undefined : {
    globalVar: '__HOME_PROMPT_OPTS__',
    value: { ...homePromptOpts, topTaskId: isBacklog ? null : topTaskId, topTaskWhy: isBacklog ? [] : topTaskWhy, ...(Object.keys(rowData).length ? { rowData } : {}) }
  }

  // LIN-3833: the copy-first card (a viewer with no runner, not yet dismissed) takes the same slot as the
  // seed-only hint: one onboarding line at the top of Home, never two.
  // LIN-4115: the halt banner. Owner = the Dispatch page's rule (lib/render-dispatch.js: `owner`, LIN-4735),
  // from the flags this page already holds. Only the owner gets the link. The run buttons are not touched.
  const haltBannerHtml = (isLanding || isBacklog) ? '' : renderHomeHaltBanner(halt, {
    urlKey,
    isOwner: featureFlags.owner === true
  })
  // LIN-4120: "Add your own task" leads to the backlog page, where Add task lives.
  const onboardingHint = (isHome && topTaskOnboarding)
    ? `<div class="home-onboarding-hint" data-testid="home-top-task-onboarding">Your workspace is ready. <a href="${escapeHtml(`/workspace/${encodeURIComponent(urlKey || '')}/backlog`)}" data-testid="home-onboarding-backlog-link">Add your own task</a> to get started — the welcome tasks are just a starting point.</div>`
    : (isHome && copyFirstCard)
      ? `<div class="home-onboarding-hint home-copy-first-card" data-testid="home-copy-first-card">`
        + `<p>Open a task and Harbour writes a prompt for its next step. Paste it into Claude Code, Codex or any coding agent, and it has everything it needs.</p>`
        + renderButton({ label: 'Got it', className: 'home-copy-first-dismiss', attrs: 'data-testid="home-copy-first-dismiss"' })
        + `</div>`
      : ''
  const setupNoticeHtml = setupNotice ? `<div class="setup-notice">
    <p>┌─ Getting started</p>
    <p>│  Set <code>LINEAR_ACCESS_TOKEN</code> in your <code>.env</code> file to log in automatically.</p>
    <p>│  Get a token from <a href="https://linear.app/settings/api">linear.app/settings/api</a></p>
    <p>└─ Or configure OAuth — see <code>.env.example</code> for details.</p>
  </div>` : ''
  // LIN-4658: the one notice every page draws from its read's cut and failed lists (lib/components/read-notice.js).
  const truncatedHtml = renderReadNotice({ truncated, cappedTiers, failedTiers, workspace })
  // LIN-3774: a secondary source that still failed after one renewal attempt is left out
  // and named here, instead of failing the whole board. Empty/absent renders ''
  // so a single-source page stays byte-identical. LIN-4552: its own small line (.source-notice), no longer the truncation box.
  // Copy: what happened, what still works, what the reader can do
  // (docs/papers/harbour/plain-language.md).
  // The sentence uses the provider's display name; data-source keeps the raw key.
  // LIN-3826: what the reader can do names only a control Settings › Sources has (sourceNoticeRemedy).
  const degradedHtml = (degradedSources || []).map(({ provider, scope }) => {
    const label = escapeHtml(getProvider(provider)?.ui?.displayName || provider)
    // LIN-4552: one small line, not a box, still saying what happened, what still works and what to do.
    const remedy = sourceNoticeRemedy(provider, label, settingsAreaUrl(urlKey || '', 'sources'))
    return `<p class="source-notice" data-testid="dashboard-source-notice" data-source="${escapeHtml(provider)}" data-remedy="${remedy.kind}">⚠ ${label} (${escapeHtml(scope)}) didn't load, so its tasks are missing; the rest is up to date. Reload, or ${remedy.html}</p>`
  }).join('\n  ')

  // LIN-4563: the reset left the footer for the Backlog page's control line, next to the project folds it resets
  // (public/app.js binds `.reset-view`). Home has no project folds, so it draws none.
  const backlogControlsHtml = isBacklog
    ? `<div class="backlog-controls" data-testid="backlog-controls"><button type="button" class="btn--quiet reset-view" data-testid="backlog-reset">reset folds</button></div>`
    : ''
  // LIN-4707: on Home the notices drawn from the tracker read (the onboarding slot, which the seed-only hint and the copy-first
  // card share, the read notice and the failed-source lines) are one region, empty in the shell, which the fill replaces
  // whole from the full page. Its wrapper takes no box (`.home-region`, display: contents). The halt banner is Harbour's
  // own and stays outside it, drawn in both modes.
  const readNotices = `${onboardingHint}
  ${setupNoticeHtml}
  ${truncatedHtml}${degradedHtml}`
  const notices = isHome
    ? `${haltBannerHtml}
  <div class="home-region" data-home-region="notices">${readNotices}</div>`
    : `${haltBannerHtml}
  ${readNotices}`
  // The page's body goes straight into the frame's <main>: Home's desk sections stay its direct children, which the
  // desk swap (public/app.js createHomeDesk, `main > .running-section`) reads, for the live placement and the fill (LIN-4707).
  // LIN-4650: Home's search filters the rows in front of you (public/home-filter.js); this line, drawn empty and hidden,
  // is where the client says what the filter left and offers the full search for the same words.
  const filterLineHtml = isHome
    ? '<p class="home-filter-line hidden" data-testid="home-filter-line"></p>'
    : ''
  // LIN-4707: where the desk sections land, the shell draws what is still coming, and what to do if it does not come.
  const fillHtml = shell ? renderHomeFill(ctx.ui?.displayName || 'your tracker') : ''
  const body = `${filterLineHtml}${notices}
  ${backlogControlsHtml}
    ${waitingHtml}
    ${runningHtml}
    ${upNextHtml}${fillHtml}
    ${isHome ? renderHomeBacklogLink({ urlKey, selectedAssignee }) : renderSection({ attrs: 'role="region" aria-label="Projects"', body: projectsHtml })}
  <!-- common.js must load first: provides escapeHtml() used by app.js -->`

  // The landing mode (no workspace: the row renderers' signed-out shape, exercised by the unit suites) sits in the public
  // frame; a workspace page sits in the signed-in frame.
  if (isLanding) {
    return renderPublicFrame({
      title: landingTitle,
      deployInfo,
      bodyClass: 'is-landing',
      followSystemTheme: true,
      stylesheets: ['/style.css'],
      scripts: HOME_SCRIPTS,
      content: body,
    })
  }

  // LIN-4563: Home and Backlog in the frame. The page's name is the h1 and the tab (`Home · <Workspace>`); Home keeps its
  // count line as the subtitle. The rail's search field is the one search field (the in-page panel retired with
  // initSearch); on Home, typing in it filters the drawn rows in place and Enter goes to the search page (LIN-4650).
  return renderFrame({
    place: isBacklog ? 'backlog' : 'home',
    // LIN-4707: the shell always draws the count line's wrapper, so the fill has one to write a member's parts into.
    subtitleHtml: isBacklog ? '' : inProgressSummaryHtml(inProgressTrees, ctx, { keepWrapper: isHome && (featureFlags?.owner === true || shell) }),
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    filters: filtersHtml,
    // stage-track.css (LIN-3968): the opened task's stage strip is the task page's stage piece, styled once.
    // run-control.css (LIN-3975): the PromptSection run control's own sheet, shared with the task page.
    // session.css (LIN-4024): the question card a ruling shows in the opened task's state block (the Sessions page's card).
    stylesheets: ['/style.css', '/stage-track.css', '/run-control.css', '/session.css', '/swipe.css'],
    htmlComment: 'AI agents: see /llms.txt for navigation guidance',
    bodyAttrs,
    embeddedData: promptOpts,
    scripts: HOME_SCRIPTS,
    content: body,
    // LIN-4707: `pending` on the shell, `done` on the full page. The fill applies only a document that says `done`, so a
    // shell, a sign-in page or an error page is never taken for Home's data.
    mainAttrs: isHome ? `data-home-fill="${shell ? 'pending' : 'done'}"` : '',
  })
}

/**
 * LIN-4707: the shell's slot for the tracker-drawn sections. Both lines are drawn here, the failed one hidden; the browser
 * (public/app.js initHomeFill) shows one or the other and writes no words. The full page's link (`?load=full`) is also the
 * way in without JavaScript: the team and assignee choices are remembered server-side, so the bare parameter keeps them.
 * @param {string} trackerName - the provider's display name
 * @returns {string}
 */
function renderHomeFill(trackerName) {
  const name = escapeHtml(trackerName)
  return `
    <div class="home-fill" data-testid="home-fill" role="status">
      <p class="home-fill__pending" data-testid="home-fill-pending">Loading your tasks from ${name}…</p>
      <p class="home-fill__failed hidden" data-testid="home-fill-failed">Your tasks didn't load from ${name}. <button type="button" class="btn--quiet" data-testid="home-fill-retry">Try again</button>, or <a href="?load=full" data-testid="home-fill-full">open the full page</a> to see what went wrong.</p>
      <noscript><p><a href="?load=full" data-testid="home-fill-noscript">Show your tasks</a></p></noscript>
    </div>`
}

/** Home's and Backlog's scripts, in load order (the frame puts common.js first and its own module last). */
const HOME_SCRIPTS = Object.freeze(['/common.js', '/purify.min.js', '/marked.min.js', '/question-cards.js', { module: '/question-records.js' }, '/home-placement.js', '/decision-panel.js', '/context.js', '/runs.js', { module: '/app.js' }])

// =============================================================================
// Sections
// =============================================================================

// LIN-4009: Home's count line is the page header's summary, under the workspace title. Each part keeps
// its state tone, so needs-you and running read differently at a glance. The testid stays on the wrapper.
// LIN-4242: `keepWrapper` (Home for the owner) always draws the wrapper, hidden when it has no parts, so the live refresh
// has an element to write the waiting part into when a ruling appears after load. Without it, no parts draws nothing.
function inProgressSummaryHtml(inProgressTrees, ctx, { keepWrapper = false } = {}) {
  const parts = ctx.rowStates ? buildInProgressCountParts(inProgressTrees, ctx.rowStates, { rulingCount: ctx.rulingCount }) : []
  if (parts.length === 0 && !keepWrapper) return ''
  const body = parts
    .map(({ text, tone }) => `<span class="in-progress-count__part" data-tone="${tone}">${escapeHtml(text)}</span>`)
    .join(' · ')
  return `<span data-testid="in-progress-count"${parts.length === 0 ? ' class="hidden"' : ''}>${body}</span>`
}

/**
 * LIN-4113: Home's "Running and recently moved". Two blocks in one section. The Running view (the In Progress rows,
 * ranked as before) is first; then the recent rows, newest first, under the label "In the last day", with the rest
 * behind "show N more" (`recent.remaining`, paged by /api/home-rows?kind=recent). A task appears once: the view has
 * already removed what Running shows. Returns '' when there is neither a Running task nor a recent row.
 */
function renderRunningSection(inProgressTrees, recent, ctx) {
  const hasRunning = !!inProgressTrees && inProgressTrees.length > 0
  const recentNodes = recent.nodes || []
  if (!hasRunning && recentNodes.length === 0 && recent.remaining === 0) return ''

  const runningHtml = hasRunning
    ? `<div class="running-items tree" data-testid="running-items">
        ${orderInProgress(inProgressTrees, ctx.rowStates)
          .map(({ projectName, node }) => renderNodeHtml(node, 'in-progress-root', ctx, { section: 'in-progress', projectName }))
          .join('\n')}
      </div>`
    : ''
  const recentHtml = recentNodes.length > 0 || recent.remaining > 0
    ? `<div class="running-recent" data-testid="running-recent">
        <div class="running-recent-label" data-testid="running-recent-label">In the last day</div>
        <div class="running-recent-items tree" data-testid="running-recent-items">
          ${recentNodes.map(node => renderNodeHtml(node, 'recent-activity-root', ctx, { section: 'recent-activity' })).join('\n')}
        </div>
        ${recent.remaining > 0 ? homeFoldHtml({ kind: 'recent', label: `show ${recent.remaining} more`, count: recent.remaining, urlKey: ctx.urlKey }) : ''}
      </div>`
    : ''

  return `
  <div class="running-section" role="region" aria-label="Running and recently moved" data-testid="running-section">
    <div class="running-header" data-testid="running-header">▼ Running and recently moved</div>
    <div class="running-body">
      ${runningHtml}
      ${recentHtml}
    </div>
  </div>`
}

/**
 * LIN-4113: Home's "Up next". Flat rows, each with its project badge; every row is openable (its details wrapper is
 * always present, so the lazy details and PromptSection mount give it the run control, "set up ›", or the copy-first view).
 */
function renderUpNextSection(upNext, ctx) {
  if (!upNext || upNext.length === 0) return ''
  const itemsHtml = upNext
    .map(node => renderNodeHtml(node, 'home-up-next-root', ctx, { section: 'home-up-next', projectName: node.projectName ?? null }))
    .join('\n')
  return `
  <div class="up-next-section" role="region" aria-label="Up next" data-testid="home-up-next-section">
    <div class="up-next-header" data-testid="up-next-header">▼ Up next</div>
    <div class="up-next-body">
      <div class="up-next-items tree" data-testid="up-next-items">
        ${itemsHtml}
      </div>
    </div>
  </div>`
}

function renderProject({ project, incomplete, completed, completedCount, upNextMore = 0, backlogCount = 0, doneCount = 0 }, ctx) {
  const { isLanding, urlKey, provider, ui } = ctx

  // LIN-341: the synthetic Periodicals group renders dispatchable template rows, not issues.
  if (project.id === PERIODICALS_PROJECT_ID) {
    return renderPeriodicalProject({ project, incomplete }, ctx)
  }

  const description = project.content ? renderProjectDescription(project.content, project.id) : ''
  const projectTarget = project.sameTab ? '' : ' target="_blank"'
  const viewLink = project.url
    ? `<a href="${project.url}"${projectTarget} class="detail-link">${project.linkText || `View in ${ui.displayName} →`}</a>`
    : ''
  const projectLink = viewLink ? `<div class="project-meta">${viewLink}</div>` : ''

  const renderNodes = nodes => nodes.map(node => renderNodeHtml(node, project.id, ctx, { section: 'project' })).join('\n')
  const incompleteTree = incomplete.length > 0 ? `<div class="tree">${renderNodes(incomplete)}</div>` : ''
  const completedHtml = completed.length > 0
    ? `<div class="tree hidden" data-completed-for="${project.id}">${renderNodes(completed)}</div>`
    : ''
  const completedToggle = completedCount > 0
    ? `<div class="completed-toggle" data-project-id="${project.id}" data-count="${completedCount}">show ${completedCount} completed</div>`
    : ''
  // LIN-4024, LIN-4120: the folds of a project (on /backlog, where the project sections live). The lead-roots overflow and
  // the project's Backlog open on a click, and their rows arrive from /api/home-rows. The overflow continues the ranked
  // order the three shown roots came from (LIN-4151). Done tasks are counted, never sent. Only Home's view sets these; the landing page does not.
  // LIN-4119 (feedback item 24): the wording is "show N more" and "N backlog". The folds and the done count are ONE
  // control line, which the page's own header and rows do not split.
  const upNextFold = upNextMore > 0
    ? homeFoldHtml({ kind: 'up-next', label: `show ${upNextMore} more`, count: upNextMore, urlKey, projectId: project.id })
    : ''
  const backlogFold = backlogCount > 0
    ? homeFoldHtml({ kind: 'backlog', label: `${backlogCount} backlog`, count: backlogCount, urlKey, projectId: project.id })
    : ''
  const doneNote = doneCount > 0 ? `<div class="home-done-count" data-testid="home-done-count">${doneCount} done</div>` : ''
  // LIN-4119: the control line holds the folds and the done count. The "·" between its parts is CSS, never text. A
  // project with none of them has no line.
  const controlParts = [upNextFold, backlogFold, doneNote].filter(Boolean)
  const controlLine = controlParts.length > 0
    ? `<div class="project-controls" data-testid="project-controls">${controlParts.join('')}</div>`
    : ''
  const defaultCollapsed = project.collapsed ? ' data-default-collapsed="true"' : ''

  // Only a *real* project gets an add-task link: synthetic ids ('__periodicals__',
  // '__no_project__') would yield a broken create URL (LIN-341). Gated on the
  // provider's UI capabilities, never a pinned Linear lookup (LIN-177 S3);
  // `ui.write` is true iff the provider overrides getCreateTaskUrl, so the call is safe.
  const createTaskProvider = provider || getProvider('linear')
  const isRealProject = !isLanding && urlKey && project.id && !project.id.startsWith('__')
  // LIN-1553/LIN-1973: providers with session-auth createIssue (ui.inlineCreate)
  // link to the dedicated create page; providers with only an external create
  // affordance (ui.write) keep the original target="_blank" deep-link. The second
  // branch is pinned verbatim by render.test.js (LIN-1973 F2).
  let addTaskLink = ''
  if (isRealProject && ui.inlineCreate) {
    const createHref = `/workspace/${encodeURIComponent(urlKey)}/task/new?projectId=${encodeURIComponent(project.id)}`
    addTaskLink = `<div class="add-task-link" data-testid="create-task"><a href="${createHref}" class="detail-link" data-testid="create-task-trigger">+ Add task</a></div>`
  } else if (isRealProject && ui.write) {
    addTaskLink = `<div class="add-task-link"><a href="${createTaskProvider.getCreateTaskUrl(urlKey, project.id)}" target="_blank" class="detail-link" data-action="create-task">+ Add task</a></div>`
  }

  // LIN-4119: the header holds the arrow and the name in their own element, and the Add task link beside it. setArrow
  // rewrites that element's text only, so the link survives a collapse, an expand and a reload.
  const projectHeader = `<div class="project-header" data-testid="project-header"><span class="project-name">${project.collapsed ? '▶' : '▼'} ${escapeHtml(project.name)}</span>${addTaskLink}</div>`

  return `
  <div class="project" data-id="${escapeHtml(project.id)}" data-testid="project" data-project-name="${escapeHtml(project.name)}"${defaultCollapsed}>
    ${projectHeader}
    ${description}
    ${projectLink}
    ${incompleteTree}
    ${controlLine}
    ${completedHtml}
    ${completedToggle}
  </div>`
}

/**
 * LIN-4024: a fold on Home. Clicking it fetches its rows from /api/home-rows and inserts them before it. A fold
 * under a started parent is hidden until that parent opens (`hiddenUntilOpen`), so it never shows under a row
 * that is collapsed. The fold is a button, so keyboard users reach it.
 */
function homeFoldHtml({ kind, label, count, urlKey = null, projectId = null, parentId = null, hiddenUntilOpen = false }) {
  const attrs = [
    `class="home-fold${hiddenUntilOpen ? ' hidden' : ''}"`,
    `data-home-fetch="${kind}"`,
    urlKey ? `data-url-key="${escapeHtml(urlKey)}"` : '',
    projectId ? `data-project-id="${escapeHtml(projectId)}"` : '',
    parentId ? `data-parent-id="${escapeHtml(parentId)}"` : '',
    `data-count="${count}"`,
    'data-offset="0"',
    'role="button" tabindex="0"',
    `data-testid="home-fold-${kind}"`,
  ].filter(Boolean).join(' ')
  return `<div ${attrs}>${escapeHtml(label)} ▶</div>`
}

/**
 * LIN-4024: the render context Home's rows use, for the rows a fold fetches. The same fields renderPage builds,
 * with no top task (the page marks that once, and the top task is always on the page).
 */
export function homeRowsContext({ workspace, urlKey, featureFlags = {}, rowStates = null, showSource = false, isLocalhost = false }) {
  const provider = getProviderForWorkspace(workspace)
  return { isLanding: false, urlKey, provider, ui: uiOf(provider), featureFlags, isLocalhost, showSource, topTask: null, rowStates, rulingCount: 0 }
}

/**
 * LIN-4024: the HTML of the rows a fold fetched, rendered as the page renders the same rows.
 * @param {Array<Object>} nodes
 * @param {{section: string, parentId: string, ctx: Object}} options - `ctx` from homeRowsContext
 */
export function renderHomeRowsHtml(nodes, { section, parentId, ctx }) {
  return nodes.map(node => renderNodeHtml(node, parentId, ctx, { section })).join('\n')
}

/**
 * LIN-4024: Home's description body. The markdown is rendered by the client on first open (public/app.js), so the
 * fold never shows the raw text. The raw text rides along as base64, the same way the "show more" block carries it.
 */
function homeDescriptionRows(issue, urlKey) {
  if (!issue.description?.trim()) return []
  const raw = Buffer.from(issue.description.trim()).toString('base64')
  const urlKeyAttr = urlKey ? ` data-url-key="${escapeHtml(urlKey)}"` : ''
  return [`<div class="home-description" data-raw-desc="${raw}"${urlKeyAttr}><div class="desc-full-content"></div></div>`]
}

// Long descriptions get a "show more" pair, cut at a word boundary.
function renderProjectDescription(description, projectId) {
  const maxLength = 150
  const escaped = escapeHtml(description)

  if (description.length <= maxLength) {
    return `<div class="project-description">${escaped}</div>`
  }

  let truncated = description.slice(0, maxLength)
  const lastSpace = truncated.lastIndexOf(' ')
  if (lastSpace > maxLength - 30) {
    truncated = truncated.slice(0, lastSpace)
  }

  return `<div class="project-description" data-desc-id="${projectId}">
    <span class="desc-truncated">${escapeHtml(truncated)}… <button class="desc-toggle">show more</button></span>
    <span class="desc-full hidden">${escaped} <button class="desc-toggle">show less</button></span>
  </div>`
}

// =============================================================================
// Periodicals (LIN-341): template rows, not issues. No "View in Linear", no
// prompt buttons, no add-task link. `data-project-type="periodicals"` drives the
// distinct colour rule in public/style.css.
// =============================================================================

function renderPeriodicalProject({ project, incomplete }, ctx) {
  const rows = incomplete.map(node => renderPeriodicalNode(node, ctx)).join('\n')
  const rowsTree = rows ? `<div class="tree">${rows}</div>` : ''

  return `
  <div class="project" data-id="${escapeHtml(project.id)}" data-project-type="periodicals">
    <div class="project-header"><span class="project-name">▼ ${escapeHtml(project.name)}</span></div>
    ${rowsTree}
  </div>`
}

function renderPeriodicalNode({ issue, periodical = {} }, { isLanding, urlKey, isLocalhost, featureFlags }) {
  const id = issue.id
  const title = periodical.title || issue.title || ''
  const mode = periodical.mode || ''

  const modeBadge = mode ? `<span class="periodical-mode">${escapeHtml(mode)}</span>` : ''
  const line = `<div class="line expandable" role="button" tabindex="0" aria-expanded="false" data-id="${escapeHtml(id)}" data-parent="${escapeHtml(PERIODICALS_PROJECT_ID)}" data-depth="0" data-section="project"><span class="state periodical-state" data-status="periodical" aria-label="Periodical">↻</span><span class="title">${escapeHtml(title)}</span>${modeBadge}</div>`

  // The landing page has no dispatch affordance: just the row.
  if (isLanding) {
    return `<div class="node" data-id="${escapeHtml(id)}">${line}</div>`
  }

  // The container carries no issue id: the shared client handler sees the absent issueId and sends `issueless: true`
  // (public/app.js, LIN-345).
  // LIN-3849: the Dispatch disclosure is a run control (it was ungated before).
  const runControls = featureFlags?.runControls === true
  const container = renderPromptContainer({
    name: periodicalPromptName(title),
    content: escapeHtml(periodical.prompt || ''),
    urlKey,
    dispatchEnabled: runControls,
    isLocalhost,
    kind: 'periodical',
    periodicalId: id,
    optionsId: `periodical-options-${id}`
  })

  // LIN-1279: "Mint + Autopilot" dispatches the same prompt plus the
  // autopilot-handoff tail with proxy context forced on. Always rendered
  // (LIN-3849: key tools have no switch).
  const autopilotContainer = renderPromptContainer({
    name: periodicalPromptName(title, { autopilot: true }),
    content: escapeHtml(periodical.autopilotPrompt || ''),
    urlKey,
    dispatchEnabled: runControls,
    isLocalhost,
    kind: 'periodical',
    periodicalId: id,
    optionsId: `periodical-autopilot-options-${id}`,
    proxyForce: true
  })

  const details = `<div class="details hidden" data-details-for="${escapeHtml(id)}" data-section="project"><div class="detail-content" data-content="prompts">${container}${autopilotContainer}</div></div>`

  return `<div class="node" data-id="${escapeHtml(id)}">${line}${details}</div>`
}

// =============================================================================
// Issue rows
// =============================================================================

/**
 * One issue node and its children.
 * @param {TreeNode|InProgressTreeNode} node
 * @param {string} parentId - raw, for `data-parent`
 * @param {Object} ctx - per-render context from renderPage
 * @param {{section: string, projectName?: string|null}} where - the section the row renders in
 */
function renderNodeHtml(node, parentId, ctx, where) {
  const { isLanding, urlKey, showSource, topTask } = ctx
  const { section, projectName = null } = where
  const { issue, children, depth } = node

  const { class: stateClass, char: stateChar, label: stateLabel } = getStateDisplay(issue.state?.type || 'unstarted')
  // LIN-4024: a started parent's folded children ("N more") make it expandable too, so the fold can open.
  const moreCount = node.more || 0
  const hasChildren = children.length > 0 || moreCount > 0
  const hasDetails = issue.url || issue.description || issue.assignee || issue.estimate || issue.dueDate || issue.completedAt || (issue.labels?.nodes?.length > 0)
  // LIN-4024: a task that needs you is always openable, even with no details: the opened task is where its ruling is answered.
  // LIN-4016: a failed task needs a person too (LIN-3968), so it opens the same way.
  const rowState = ctx.rowStates?.get(issue.identifier)
  const needsYou = needsAPerson(rowState?.state)
  // Children, details or a ruling to answer make the row expandable (collapsed until clicked; no arrow glyph, LIN-4010).
  // LIN-4113: an Up next row is always openable, even with no url or description, so the run control mounts on it.
  const alwaysOpenable = section === 'home-up-next'
  const canExpand = hasChildren || hasDetails || needsYou || alwaysOpenable
  const source = issueSource(issue)

  // Badges after the title, in this order.
  const isFeed = section === 'in-progress' || section === 'recent-activity' || section === 'home-up-next'
  const feedProjectName = section === 'recent-activity' ? node.projectName : projectName
  const badges = []
  // Recent activity: the node's own activity time/kind (LIN-490); falls back to
  // completedAt for callers that attach no activity metadata.
  const activityAt = section === 'recent-activity' ? (node.activityAt || issue.completedAt) : null
  if (section === 'recent-activity' && depth === 0 && activityAt) {
    const activityWord = node.activityKind ? `${node.activityKind} ` : ''
    badges.push(`<span class="completed-time">${activityWord}${formatRelativeTime(activityAt)}</span>`)
  }
  // LIN-4010: the project is muted text after the title, not bracketed beside the state.
  if (isFeed && depth === 0 && feedProjectName) {
    badges.push(`<span class="in-progress-project">${escapeHtml(feedProjectName)}</span>`)
  }
  // LIN-4139: an Up next row's one-line "why" (its priority, due or added date, and unblocks count), after the project name.
  if (section === 'home-up-next' && depth === 0 && node.why) {
    badges.push(`<span class="up-next-why" data-testid="up-next-why">${escapeHtml(node.why)}</span>`)
  }
  // LIN-903: a nested in-progress subtask whose own project differs from its
  // display group shows it as an inline tag (set by buildInProgressForest only
  // when it differs). Inline span only: the box-drawing scaffold is LIN-850 LOCKED.
  if (section === 'in-progress' && depth > 0 && node.projectTag) {
    badges.push(`<span class="in-progress-project">${escapeHtml(node.projectTag)}</span>`)
  }
  // LIN-544: where the task came from, only in a workspace merging >1 provider.
  if (showSource) {
    badges.push(`<span class="source-badge" data-testid="issue-source" data-source="${escapeHtml(source)}">${escapeHtml(source)}</span>`)
  }
  // LIN-4010: an expandable row has no arrow glyph. The row is the button (role, tabindex, aria-expanded below).

  const lineClasses = ['line', canExpand && 'expandable', hasChildren && 'has-children'].filter(Boolean).join(' ')
  // LIN-566: expandable rows are real keyboard controls; aria-expanded is owned by
  // toggleItem (and applyState on load) in the client.
  const expandableAttrs = canExpand ? ' role="button" tabindex="0" aria-expanded="false"' : ''

  // LIN-2944 P1 F3 / N2: mark Home's top task on the first row whose binding-aware
  // key (`nodeKey` = `source:id`, the key orderIssuesForSwipe uses) matches, not the
  // raw id: with repoA#1 and repoB#1 only the front card's own row is marked. The
  // shared holder is consumed once so the same issue's two appearances (LIN-732)
  // get one mark.
  let topTaskAttrs = ''
  if (topTask && !topTask.marked && nodeKey(issue) === topTask.key) {
    topTask.marked = true
    topTaskAttrs = ` data-top-task="1" data-why="${escapeHtml(JSON.stringify(topTask.why || []))}"`
  }

  const status = renderStatusPill({ state: stateClass, char: stateChar, variant: 'bare', attrs: `data-status="${stateClass}" aria-label="Status: ${stateLabel}"` })
  // LIN-3833: the task's state words. LIN-3968: on every task row, not only In Progress; a row with nothing useful
  // to say has no words (buildRowStates gives null). An inline span after the title, so the box-drawing scaffold
  // (LIN-850, locked) is untouched; CSS moves it under the title on a phone.
  // LIN-4114: a waiting task kept as a context row has no state words (its card is in Waiting on you, not here).
  const rowWords = ctx.waitingContextIds?.has(issue.identifier) ? null : rowState?.words
  const rowStateHtml = rowWords ? `<span class="row-state" data-tone="${rowState.tone || 'quiet'}" data-testid="issue-row-state">${escapeHtml(rowWords)}</span>` : ''
  const line = `<div class="${lineClasses}"${expandableAttrs} data-id="${issue.id}"${topTaskAttrs} data-testid="issue-line" data-identifier="${escapeHtml(issue.identifier || '')}" data-parent="${parentId}" data-depth="${depth}" data-section="${section}">${status}<span class="${stateClass === 'done' ? 'title done' : 'title'}">${escapeHtml(issue.title)}</span>${rowStateHtml}${badges.join('')}</div>`

  // LIN-442: the signed-in dashboard defers the detail block (the dominant
  // per-issue payload) to `/api/detail/:issueId` on first expand, so the row
  // carries an empty lazy wrapper. The landing page has no such route, so it
  // renders details inline.
  let details = ''
  if (hasDetails || needsYou || alwaysOpenable) {
    if (isLanding) {
      const content = renderDetailsContent(issue, { isLanding, urlKey, featureFlags: ctx.featureFlags, provider: ctx.provider, section })
      if (content) {
        details = `<div class="details hidden" data-details-for="${issue.id}" data-section="${section}">${content}</div>`
      }
    } else {
      const urlKeyAttr = urlKey ? ` data-url-key="${escapeHtml(urlKey)}"` : ''
      // LIN-1903: the issue's own provenance goes on the wrapper unconditionally
      // (unlike the badge) so the client can forward it as `/api/detail`'s `source`
      // and resolve THIS issue's binding in a merged multi-binding workspace.
      details = `<div class="details hidden" data-details-for="${issue.id}" data-section="${section}" data-source="${escapeHtml(source)}" data-lazy="1"${urlKeyAttr}></div>`
    }
  }

  const moreFold = moreCount > 0
    ? homeFoldHtml({ kind: 'more-of-parent', label: `show ${moreCount} more`, count: moreCount, urlKey, parentId: issue.id, hiddenUntilOpen: true })
    : ''
  const childrenHtml = hasChildren
    ? `<div class="children">${children.map(child => renderNodeHtml(child, issue.id, ctx, where)).join('\n')}${moreFold}</div>`
    : ''

  return `<div class="${depth > 0 ? 'node hidden' : 'node'}" data-id="${issue.id}">${line}${details}${childrenHtml}</div>`
}

// =============================================================================
// Details fragment
// =============================================================================

/** Non-promptable labels as escaped, comma-joined plain text. */
export function renderDisplayLabels(issue) {
  return (issue.labels?.nodes || [])
    .filter(l => !PROMPT_LABELS.has(l.name))
    .map(l => escapeHtml(l.name))
    .join(', ')
}

const detailLine = text => `<div class="detail-line"><span class="detail-text">${escapeHtml(text.trim())}</span></div>`

// Up to `max` non-empty lines as detail lines.
function detailLines(text, max) {
  return text.split('\n').slice(0, max).filter(l => l.trim()).map(detailLine)
}

// The description block. Only the landing page splits `---` delimited prompt
// blocks out as copyable prompts (LIN-151: real issues with markdown `---`
// separators must not become prompt containers).
function descriptionRows(issue, { isLanding, urlKey }) {
  if (!issue.description) return []
  const desc = issue.description.trim()

  const promptBlock = isLanding && desc.match(/^([\s\S]*?)---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/)
  if (promptBlock) {
    const [, intro, promptContent, remainder] = promptBlock
    return [
      ...(intro.trim() ? detailLines(intro.trim(), 3) : []),
      ...(promptContent.trim() ? [renderPromptContainer({ name: 'Setup Prompt', content: escapeHtml(promptContent.trim()) })] : []),
      ...(remainder?.trim() ? detailLines(remainder.trim(), 2) : [])
    ]
  }

  const descLines = desc.split('\n')
  if ((descLines.length > 3 || desc.length > 300) && !isLanding) {
    // LIN-156: long descriptions get show more/less. The raw text rides along as
    // base64 so the client can render markdown from an attribute-safe value.
    const truncatedText = descLines.slice(0, 3).filter(l => l.trim()).map(l => escapeHtml(l.trim())).join('<br>')
    const urlKeyAttr = urlKey ? ` data-url-key="${escapeHtml(urlKey)}"` : ''
    return [`<div class="issue-description" data-desc-id="${issue.id}" data-raw-desc="${Buffer.from(desc).toString('base64')}"${urlKeyAttr}>
          <span class="desc-truncated">${truncatedText}${descLines.length > 3 ? '…' : ''} <button class="issue-desc-toggle">show more</button></span>
          <span class="desc-full hidden"><span class="desc-full-content"></span> <button class="issue-desc-toggle">show less</button></span>
        </div>`]
  }
  return detailLines(desc, 3)
}

// "LIN-1 · Ada · 3 pts · due Oct 5 · label". Each provider-supplied item is
// escaped on its own (never the joined string: the labels item is already HTML).
function metaRow(issue, ui) {
  const meta = []
  if (issue.identifier) meta.push(escapeHtml(issue.identifier))
  if (issue.assignee?.name) meta.push(escapeHtml(issue.assignee.name))
  if (issue.estimate && ui.estimates) meta.push(escapeHtml(`${issue.estimate} pts`))
  if (issue.completedAt) {
    meta.push(`completed ${formatDate(issue.completedAt)}`)
  } else if (issue.dueDate) {
    meta.push(`due ${formatDate(issue.dueDate)}`)
  }
  const labelsHtml = renderDisplayLabels(issue)
  if (labelsHtml) meta.push(labelsHtml)
  return meta.length > 0 ? [`<div class="detail-line"><span class="detail-meta">${meta.join(' · ')}</span></div>`] : []
}

// The lazy toggles (LIN-522): each is initialised on first expand by its client
// module (public/app.js loadLazySection). Order is the page order; sessions needs
// the run controls (LIN-3849: no way to run means no sessions can exist).
const LAZY_SECTIONS = [
  { name: 'context', label: 'Context' },
  { name: 'sessions', label: 'Dispatched runs', needsFlag: 'runControls' }
]

function lazySectionRows(attrs, featureFlags) {
  return LAZY_SECTIONS
    .filter(({ needsFlag }) => !needsFlag || featureFlags[needsFlag] === true)
    .flatMap(({ name, label }) => [
      `<div class="detail-toggle nested-toggle" data-toggle="${name}"${attrs}>${label} ▶</div>`,
      `<div class="detail-content hidden" data-content="${name}"><div class="${name}-section" data-${name}-placeholder="1"></div></div>`
    ])
}

function attachmentRows(issue, urlKey) {
  const images = collectTaskImages(issue, issue.comments?.nodes || issue.comments || [])
  if (images.length === 0) return []
  const items = images.map(img => {
    const src = imageRelaySrc(img.url, urlKey)
    const titleAttr = img.title ? ` title="${escapeHtml(img.title)}"` : ''
    return `<a class="attachment-item" href="${escapeHtml(src)}" target="_blank" rel="noopener" data-source="${escapeHtml(img.source)}"><img class="attachment-image" src="${escapeHtml(src)}" loading="lazy" alt="${escapeHtml(img.title || 'attachment')}"${titleAttr} data-original-src="${escapeHtml(img.url)}"></a>`
  }).join('')
  return [
    `<div class="detail-toggle nested-toggle" data-toggle="attachments" data-testid="attachments-toggle" data-url-key="${escapeHtml(urlKey)}">Attachments (${images.length}) ▶</div>`,
    `<div class="detail-content hidden" data-content="attachments" data-testid="attachments-content"><div class="attachments-grid">${items}</div></div>`
  ]
}

/**
 * The INNER content of an issue's details block, without the `.details` wrapper
 * ('' when there is nothing to show). The signed-in dashboard serves it lazily
 * (`/api/detail/:issueId`, LIN-442); the landing page inlines it.
 *
 * Position-independent except the dispatch-disclosure ids, which must be unique per
 * render instance: the same issue can appear in two sections at once (LIN-732), so
 * `section` is folded into the instance key.
 *
 * @param {Issue} issue - raw `{ nodes }`-labelled shape
 * @param {Object} [opts]
 * @param {string} [opts.section] - section the instance renders in
 * @returns {string}
 */
/**
 * LIN-3833: the opened task on Home, state first. The facts, then the opened-task control
 * (PromptSection's state block and its step or run control, mounted here), then one links row, then
 * folds: Sessions, Description (with Edit), Comments and Attachments. Folded by default; each opens in
 * place through the shared `.detail-toggle` handler. Context leaves Home (it stays on Swipe;
 * LIN-4537 retired Brief and Recap everywhere), and the nine Details toggles and the Prompts toggle are gone. Signed-in only.
 *
 * Viewers without a runner (copy-first) get the quiet "Set up Simple Dispatcher or the Claude Code runner ›"
 * line (LIN-4698, to Settings › Taking work); a run-controls
 * viewer can already take work, so no runner line is shown to them.
 */
function renderHomeDetailsContent(issue, { urlKey, featureFlags, provider, section }) {
  const ui = uiOf(provider)
  const providerName = provider?.name
  const sourceAttr = providerName ? ` data-source="${escapeHtml(providerName)}"` : ''
  const instanceKey = section ? `${section}-${issue.id}` : issue.id
  const identifier = issue.identifier || issue.id
  const runControls = featureFlags.runControls === true
  const lines = []

  const facts = [identifier, issue.project?.name || null, issue.updatedAt ? `updated ${formatRelativeTime(issue.updatedAt)}` : null]
  lines.push(`<div class="opened-task-facts" data-testid="opened-task-facts">${facts.filter(Boolean).map(f => escapeHtml(f)).join(' \u00b7 ')}</div>`)

  // The opened-task component: the state block and the control come from PromptSection (see
  // public/app.js mountHomePromptSections), so Home and Swipe share them.
  lines.push(`<div class="home-prompt-mount" data-prompt-mount="1"` +
    ` data-issue-id="${escapeHtml(issue.id)}"` +
    ` data-identifier="${escapeHtml(issue.identifier || '')}"` +
    ` data-title="${escapeHtml(issue.title || '')}"` +
    ` data-url="${escapeHtml(issue.url || '')}"` +
    sourceAttr +
    ` data-url-key="${escapeHtml(urlKey || '')}"` +
    ` data-node-key="${escapeHtml(nodeKey(issue))}"` +
    ` data-state-type="${escapeHtml(issue.state?.type || '')}"` +
    ` data-instance-key="${escapeHtml(instanceKey)}"></div>`)

  const links = []
  const taskHref = taskPageHref({ urlKey, identifier, source: providerName })
  if (taskHref) links.push(`<a class="detail-link task-page-link" href="${escapeHtml(taskHref)}" data-testid="issue-task-page-link">Task page \u203A</a>`)
  if (featureFlags.taskChat === true) {
    const chatQuery = sourceQuery(providerName)
    const chatHref = `/workspace/${encodeURIComponent(urlKey)}/task-chat?task=${encodeURIComponent(identifier)}${chatQuery ? `&${chatQuery}` : ''}`
    links.push(`<a class="detail-link" href="${escapeHtml(chatHref)}" data-testid="issue-chat-link">Chat \u2197</a>`)
  }
  if (issue.url) {
    const target = issue.sameTab ? '' : ' target="_blank"'
    const linkText = issue.linkText || `Open in ${ui.displayName} \u2197`
    links.push(`<a href="${escapeHtml(issue.url)}"${target} class="detail-link" data-testid="issue-provider-link">${escapeHtml(linkText)}</a>`)
  }
  if (links.length) lines.push(`<div class="opened-task-links">${links.join('')}</div>`)

  // LIN-4010: the folds are one row of toggles (Sessions with its count, Description, Comments); each fold's body sits
  // under the row, folded by default. The copy-first viewer's runner line is the Home box's own foot (prompt-section.js).
  const sectionAttrs = ` data-issue-identifier="${escapeHtml(identifier)}" data-url-key="${escapeHtml(urlKey)}"${sourceAttr}`
  const folds = []
  const foldBodies = []
  if (runControls) {
    folds.push(`<div class="detail-toggle nested-toggle" data-toggle="sessions" data-testid="sessions-toggle"${sectionAttrs}>Runs<span class="opened-task-fold-count" data-fold-count="sessions"></span> \u25B6</div>`)
    foldBodies.push('<div class="detail-content hidden" data-content="sessions"><div class="sessions-section" data-sessions-placeholder="1"></div></div>')
  }

  const description = [...homeDescriptionRows(issue, urlKey), ...metaRow(issue, ui)]
  // LIN-4024: Edit leaves the page, so it is a plain link, not a fold toggle.
  if (ui.inlineEdit) {
    const editQuery = sourceQuery(providerName)
    const editHref = `/workspace/${encodeURIComponent(urlKey)}/task/${encodeURIComponent(issue.id)}/edit${editQuery ? '?' + editQuery : ''}`
    description.push(`<a class="detail-link" href="${escapeHtml(editHref)}" data-testid="issue-edit-link">Edit \u2197</a>`)
  }
  if (description.length > 0) {
    folds.push('<div class="detail-toggle nested-toggle" data-toggle="description" data-testid="issue-description-toggle">Description \u25B6</div>')
    foldBodies.push(`<div class="detail-content hidden" data-content="description">${description.join('')}</div>`)
  }

  if (ui.comments) {
    folds.push(`<div class="detail-toggle nested-toggle" data-toggle="comments" data-issue-id="${escapeHtml(issue.id)}" data-url-key="${escapeHtml(urlKey)}"${sourceAttr}>Comments \u25B6</div>`)
    foldBodies.push(`<div class="detail-content hidden" data-content="comments">
      <div class="comments-loading hidden">Loading comments...</div>
      <div class="comments-error hidden"></div>
      <div class="comments-list"></div>
    </div>`)
  }
  if (folds.length) lines.push(`<div class="opened-task-folds" data-testid="opened-task-folds">${folds.join('')}</div>`)
  lines.push(...foldBodies)
  if (ui.attachments) lines.push(...attachmentRows(issue, urlKey))

  // LIN-3968 item 7: the opened task is one contained block, set apart from the rows around it.
  return `<div class="opened-task" data-testid="opened-task">${lines.join('')}</div>`
}

export function renderDetailsContent(issue, { isLanding = false, urlKey = null, featureFlags = {}, provider = null, section = '', layout = 'legacy' } = {}) {
  // LIN-3833: the Home layout (state first, folds, one links row) is opt-in: the lazy detail route asks
  // for it. The default, and the landing branch, keep today's markup (C14; lin-3833-landing-details-pin).
  if (layout === 'home' && !isLanding) return renderHomeDetailsContent(issue, { urlKey, featureFlags, provider, section })
  const ui = uiOf(provider)
  const signedIn = !isLanding && !!urlKey
  const instanceKey = section ? `${section}-${issue.id}` : issue.id
  const providerName = provider?.name
  // LIN-1904/LIN-1910: the resolved provider rides along as `?source=` / `data-source`
  // so each fragment resolves THIS issue's own provider, not the workspace's active one.
  const sourceAttr = providerName ? ` data-source="${escapeHtml(providerName)}"` : ''
  const identifier = issue.identifier || issue.id

  const details = [...descriptionRows(issue, { isLanding, urlKey }), ...metaRow(issue, ui)]

  // LIN-1553/LIN-1565: link to the dedicated task-edit page, gated on
  // ui.inlineEdit ONLY (the route re-reads the same flag, so the two never
  // disagree). An <a>, so app.js leaves it as a plain link. Carries the canonical id.
  if (signedIn && ui.inlineEdit) {
    const editQuery = sourceQuery(providerName)
    const editHref = `/workspace/${encodeURIComponent(urlKey)}/task/${encodeURIComponent(issue.id)}/edit${editQuery ? '?' + editQuery : ''}`
    details.push(`<a class="detail-toggle nested-toggle" href="${escapeHtml(editHref)}" data-testid="issue-edit-link">Edit ↗</a>`)
  }

  // LIN-3331: the one entry point to the per-task page. Deliberately outside the
  // inlineEdit gate: the task page is a drill-down with no view-tier flag.
  if (signedIn) {
    const taskHref = taskPageHref({ urlKey, identifier, source: providerName })
    if (taskHref) {
      details.push(`<a class="detail-toggle nested-toggle task-page-link" href="${escapeHtml(taskHref)}" data-testid="issue-task-page-link">task page ↗</a>`)
    }
  }

  // LIN-158: comments live inside Details so users expand the description first.
  if (signedIn && ui.comments) {
    details.push(`<div class="detail-toggle nested-toggle" data-toggle="comments" data-issue-id="${escapeHtml(issue.id)}" data-url-key="${escapeHtml(urlKey)}"${sourceAttr}>Comments ▶</div>`)
    details.push(`<div class="detail-content hidden" data-content="comments">
      <div class="comments-loading hidden">Loading comments...</div>
      <div class="comments-error hidden"></div>
      <div class="comments-list"></div>
    </div>`)
  }

  // LIN-652: hidden gallery of every image attached to the task, only when at
  // least one exists, and only for providers with the `attachments` capability.
  if (signedIn && ui.attachments) {
    details.push(...attachmentRows(issue, urlKey))
  }

  if (signedIn) {
    const sectionAttrs = ` data-issue-identifier="${escapeHtml(identifier)}" data-url-key="${escapeHtml(urlKey)}"${sourceAttr}`
    details.push(...lazySectionRows(sectionAttrs, featureFlags))

    // LIN-1007: flag-gated navigation to the experimental task-chat page with THIS
    // task preselected (`?task=`); the one narrow exception to "experimental
    // surfaces are a Settings link only". Strictly `taskChat === true`.
    if (featureFlags.taskChat === true) {
      const chatQuery = sourceQuery(providerName)
      const chatHref = `/workspace/${encodeURIComponent(urlKey)}/task-chat?task=${encodeURIComponent(identifier)}${chatQuery ? `&${chatQuery}` : ''}`
      details.push(`<a class="detail-toggle nested-toggle" href="${escapeHtml(chatHref)}" data-testid="issue-chat-link">Chat ↗</a>`)
    }
  }

  const lines = []
  if (details.length > 0) {
    lines.push(`<div class="detail-toggle" data-toggle="details">Details ▶</div>`)
    lines.push(`<div class="detail-content hidden" data-content="details">${details.join('')}</div>`)
  }

  // LIN-2944 P1: Home mounts the same `PromptSection` Swipe uses. The server emits
  // one placeholder with the issue's identity, provenance (LIN-1904/LIN-1910) and
  // per-instance key (LIN-732); public/app.js mounts it after the lazy fragment is
  // injected, fed by `window.__HOME_PROMPT_OPTS__`. Always rendered for signed-in
  // users: F9 shows the disabled primary with a reason rather than hiding it.
  if (!isLanding) {
    // N2: `data-node-key` is the binding-aware key, so the client can tell whether
    // THIS opened task is the marked top one.
    const mount = `<div class="home-prompt-mount" data-prompt-mount="1"` +
      ` data-issue-id="${escapeHtml(issue.id)}"` +
      ` data-identifier="${escapeHtml(issue.identifier || '')}"` +
      ` data-title="${escapeHtml(issue.title || '')}"` +
      ` data-url="${escapeHtml(issue.url || '')}"` +
      sourceAttr +
      ` data-url-key="${escapeHtml(urlKey || '')}"` +
      ` data-node-key="${escapeHtml(nodeKey(issue))}"` +
      ` data-instance-key="${escapeHtml(instanceKey)}"></div>`
    lines.push(`<div class="detail-toggle" data-toggle="prompts">Prompts ▶</div>`)
    lines.push(`<div class="detail-content hidden" data-content="prompts">${mount}</div>`)
  }

  // LIN-3098 S4b: "run on my machine ›" sits outside both collapsed sections so it
  // shows as soon as the task opens, whatever the flags say.
  if (signedIn) {
    lines.push(`<div class="detail-line">${renderRunnerLink(urlKey)}</div>`)
  }

  if (issue.url) {
    const linkText = issue.linkText || `View in ${ui.displayName} →`
    const target = issue.sameTab ? '' : ' target="_blank"'
    lines.push(`<div class="detail-line"><a href="${issue.url}"${target} class="detail-link">${linkText}</a></div>`)
  }

  return lines.join('')
}
