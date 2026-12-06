// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// Jira Cloud Provider — Phase 1 (LIN-1885) + Phase 2 writes (LIN-1886, both of
// LIN-275)
// =============================================================================
//
// Phase 1 was read-only Jira Cloud on API-token Basic auth. Phase 2 (LIN-1886)
// adds the write surface: updateIssue (title/description/status transitions),
// createComment, label mutation. LIN-2018 re-pointed the canonical TEAM level
// at Jira projects; LIN-2011 re-pointed the canonical PROJECT level at Jira
// EPICS (team-managed via native `fields.parent`, company-managed via legacy
// "Epic Link" custom-field discovery — see `isEpicParent`/
// `_resolveEpicLinkFieldId` below). LIN-4451 adds createIssue: a Jira project
// is the team (LIN-2018), so the create contract needs no new concept. Still
// out of scope: comment edit/delete, relation writes (LIN-4645 added the
// relation and issue-detail READS the agent API serves), file upload (so a feedback
// screenshot is refused, 422), and story-point mapping (LIN-1888) — `supports()`
// is the live answer, this list is not exhaustive by construction. OAuth 3LO is NO LONGER out of scope: it landed as
// LIN-1887/LIN-1890 (routes at routes/jira-auth.js; `JIRA_OAUTH_SCOPES`, in
// ./oauth.js, includes `write:jira-work`) and sits alongside the API-token
// Basic shape. See LIN-275's
// plan of record (Revision 4) and LIN-1886's research comments for the
// full reasoning.
//
// --- Capability profile (LIN-1886) -------------------------------------------
//   write:     true  → overrides getCreateTaskUrl. Since LIN-4451 the in-app form
//                      (inlineCreate, from supports('createIssue')) replaces the
//                      deep link in render.js; the override stays as the write
//                      gate that "+ Add task" needs
//   comments:  true  → fetchIssueComments (read) + createComment (write)
//   subtasks:  true  → Jira's native one-level subtasks map to parent/children
//                      on a best-effort basis (fetchIssueContext)
//   estimates: false → no story-point mapping this phase (LIN-1888)
//   teams:     true  → fetchTeams returns the tenant's Jira projects mapped to
//                      canonical teams, id = project key (LIN-2018, Option 2 of
//                      the LIN-2007 ruling) — no in-tree `ui.teams` flag exists,
//                      so this is expressed purely by the read no longer being
//                      empty. INDEPENDENT of the canonical PROJECT level: since
//                      LIN-2011, canonical `project` comes from EPICS
//                      (`_epicToCanonicalProject`/`fetchProjects`), not from
//                      Jira project objects — a Jira project's own numeric id
//                      is no longer surfaced as a canonical project anywhere,
//                      only as this canonical team.
//   cycles:    false → simply not overridden (no in-tree `ui.cycles` flag
//                      either — cycles:false is the base's un-overridden decline)
//   priority:  false → `ui.priority` override (LIN-1886): priority is READ
//                      (Jira's priority mapped onto Harbour's 0-4 scale by
//                      `jiraPriorityToHarbour`, LIN-4641) but never written
//                      back, so the in-app edit form hides the control rather
//                      than offer an edit that would be dropped (D3)
//   inlineEdit: true → updateIssue is implemented (LIN-1886)
//   inlineCreate: true → createIssue is implemented (LIN-4451), derived from supports()
//   attachments: fetchAttachment (LIN-4667) resolves an `att:` handle to the
//                      attachment's Jira content URL, so the relay answers 422
//                      ATTACHMENT_HOST_NOT_ALLOWED (a Jira host is not an upload
//                      host; no credential is relayed, finding-79764ec8). `ui.attachments`
//                      (the dashboard image gallery) stays off
//   issueDetail/relations: true → the agent API's GET /api/proxy/issues/:id and
//                      /relations/:id (LIN-4645), derived from supports(); search: false
//   viewer:    true  → `viewer(scope)` from GET /rest/api/3/myself (LIN-4657), so
//                      /api/proxy/me answers on Jira. Not the assignee filter's
//                      Me: that is the signed-in person's stored sign-in name,
//                      never viewer() (LIN-4644, server.js canFilterByMeFor)
//
// --- Credential / scope shape --------------------------------------------------
// Jira Basic auth needs THREE fields per request (`email`, `apiToken`, `site`),
// unlike GitHub's bare token/repo-string scope. `_clientFor(scope)` therefore
// accepts only a `{ email, apiToken, site }` credential object (built by
// `getWorkspaceCallScope`'s Jira branch — LIN-1885 beat 3) or falls back to a
// boot-configured `client` (the unit-test / DI path, mirroring
// GitHubProvider._requireClient). There is no bare-string scope for Jira: a
// site alone cannot authenticate, and packing all three into one string was
// explicitly rejected by the LIN-1885 research (a second credential
// representation with two writers/parsers) in favor of this per-provider
// dispatch, which is what `getBindingCallScope`/`getWorkspaceCallScope` already
// are for github vs. everyone else.
//
// --- Write-path design notes (LIN-1886, Revision 4) --------------------------
//   D1 (unrenderable-content refusal): a description-overwrite refuses (422)
//     whenever the CURRENT stored ADF contains anything `markdownToAdf` cannot
//     rebuild from `adfToMarkdown`'s output (`adfHasUnrenderableContent`) —
//     never a silent, corrupting overwrite. The gate is derived from the
//     WRITER's vocabulary, not the reader's (LIN-1886 review Blocker 3).
//   D2 (status transitions, LIN-2018 root fix): `patch.stateId` is matched
//     EXACTLY against the issue's current real status id — a same-id patch is
//     a no-op (no `getTransitions`/`doTransition` call at all); otherwise the
//     transition whose `to.id` matches `patch.stateId` exactly wins, and a
//     screen-required transition refuses (422). This replaced the earlier
//     first-match-on-`statusCategory` scheme (LIN-1941's hazard: a `done`
//     target could land on "Won't Do" instead of "Done") now that `states()`
//     exposes the project's own real status ids to match against, rather than
//     a synthetic 3-entry vocabulary with no per-status identity. An id this
//     integration cannot match against any transition (a stale id, a
//     synthetic legacy alias like `"canceled"`) refuses loudly (422) rather
//     than guessing — it can never silently land on the wrong status.
//     A symbolic alias is resolved to an id BEFORE this method, by the route
//     (`resolveStateRef` over `states()`): since LIN-4642 "Won't Do" reads
//     canceled rather than completed, so `'done'` resolves to "Done" alone and
//     `'canceled'` to "Won't Do", where both used to 422 or miss.
//   D3 (priority exclusion): `patch.priority` is never mapped into the Jira PUT
//     body — silently dropped, mirroring `ui.priority: false` hiding the
//     control client-side.
//   D4 (patch-field refusal): `patch.projectId` (any value) and
//     `patch.parentId === null` refuse (422) — Jira cannot honor either through
//     this integration.
//
// `issueWriteGuard` / `issueDescription` / `issueLabels` / `updateIssueLabels`
// are route-internal reads the write routes call unconditionally (mirrors
// `lib/providers/github/index.js:775-847`) — deliberately OFF the declared
// `PROVIDER_SURFACE`, gated by method EXISTENCE in the routes
// (`denyIfMissingRead`), not by `supports()`.

import { ProviderInterface } from '../interface.js'
import { registerProvider } from '../registry.js'
import { SOURCE_JIRA, STATE_ORDER, PRIORITY_LABELS } from '../models.js'
import { BACKLOG_STATUS_WORDS, CANCELED_STATUS_WORDS, normalizeStatusName } from '../status-words.js'
// The one "this reference cannot be resolved / this write cannot be honored"
// error class both write surfaces (routes/proxy.js, routes/workspace-api.js)
// already map to a clean 422 — reused for the D1/D2/D4 refusals below (mirrors
// GitHub's `githubStateIdToCanonicalType`, see lib/providers/github/index.js).
import { RefResolutionError } from '../../proxy-ref-resolver.js'
import { PartialWriteError } from '../../partial-write-error.js'
import { createJiraClient, DEFAULT_SEARCH_CAP, DEFAULT_PROJECT_CAP } from './client.js'
import { isJiraOAuthConfigured, fetchJiraAccessibleResources } from './oauth.js'
import { parentNextOf } from '../../recommendation-facts.js'
import { extractPeriodicalGateId } from '../../periodicals.js'
import { adfToMarkdown, markdownToAdf, adfHasUnrenderableContent } from './adf.js'
import { getStateOrder } from '../state-map.js'
import { COUSIN_CAP, SIBLING_CAP } from '../../openrouter.js'
import { collectIssueAttachments, mergeAncestorAttachments } from '../../proxy-wire.js'
// LIN-4502: descriptions are read with adfToMarkdown and written with markdownToAdf, the
// one codec. The As-asked region (an ADF block plus the `harbour.asAsked` entity property)
// is retired; the property left on issues it wrote is orphaned and never read or removed.

export { createJiraClient } from './client.js'

// -----------------------------------------------------------------------------
// Pure state mapping — a Jira status (+ the issue's resolution) → canonical state.
// -----------------------------------------------------------------------------
//
// Jira workflow statuses are fully customizable per-project/per-workflow, so
// the PRIMARY signal is the status category every status belongs to:
// `new` | `indeterminate` | `done`. But Jira has no backlog or cancelled
// category: a "Backlog" status sits in `new` beside "To Do", and a "Won't Do"
// status sits in `done` beside "Done" (LIN-4642). So the name refines the
// category, and only WITHIN it — never across it:
//   - `new` + a backlog status name (BACKLOG_STATUS_WORDS) → backlog
//   - `done` + a canceled status name (CANCELED_STATUS_WORDS), or a won't-do
//     resolution on the issue → canceled
//   - `done` + resolution "Duplicate" → duplicate (terminal, read like
//     canceled across every surface, LIN-276)
//   - everything else exactly as the category says: a status NAMED "Done" in
//     `new` still reads unstarted, one named "Backlog" in `done` still reads
//     completed, and "Selected for Development" / "Open" stay unstarted.
// Names match whole (normalized: lowercase, trimmed, curly apostrophe folded),
// never as a substring. The word lists live in lib/providers/status-words.js.
//
// Resolution is read by NAME because tenants rename resolutions (Cloud's
// default ids 10000 Done / 10001 Won't Do / 10002 Duplicate / 10003 Cannot
// Reproduce are not stable across sites). A status in `new`/`indeterminate`
// carrying a stale resolution (a workflow that does not clear it on reopen)
// is NOT read as canceled — resolution only refines `done`.
//
// `jiraStatusToType` is the ONE place this mapping lives — shared by
// `jiraStatusToCanonical` below (per-issue), `_toCanonicalIssue`'s
// completedAt, and `states()` (per-project vocabulary, which has no
// resolution, so a status reads by name and category alone) — so the issue
// read, the status menu and an agent's stateId resolution cannot drift.
const BACKLOG_NAMES = new Set(BACKLOG_STATUS_WORDS)
const CANCELED_NAMES = new Set(CANCELED_STATUS_WORDS)
const WONT_DO_RESOLUTIONS = new Set(["won't do", "won't fix", 'cannot reproduce', 'incomplete'])
const DUPLICATE_RESOLUTIONS = new Set(['duplicate'])

/**
 * @param {{ name?: string, statusCategory?: { key?: string } }|null|undefined} status
 * @param {{ name?: string }|null|undefined} [resolution] the issue's `fields.resolution`
 * @returns {'backlog'|'unstarted'|'started'|'completed'|'canceled'|'duplicate'}
 */
export function jiraStatusToType(status, resolution = null) {
  const key = status?.statusCategory?.key
  const name = normalizeStatusName(status?.name)
  if (key === 'new') return BACKLOG_NAMES.has(name) ? 'backlog' : 'unstarted'
  if (key === 'indeterminate') return 'started'
  if (key === 'done') {
    const resolutionName = normalizeStatusName(resolution?.name)
    if (DUPLICATE_RESOLUTIONS.has(resolutionName)) return 'duplicate'
    if (CANCELED_NAMES.has(name) || WONT_DO_RESOLUTIONS.has(resolutionName)) return 'canceled'
    return 'completed'
  }
  // Unrecognized/missing category — a safe, non-terminal default rather than
  // guessing at a terminal type from a name alone.
  return 'unstarted'
}

/**
 * Exported so the mapping is unit-testable in isolation (mirrors
 * githubStateToCanonical).
 *
 * The canonical state also carries the issue's REAL Jira status `id`
 * (LIN-2018 — previously a synthetic 3-entry vocabulary id, LIN-1886 D2).
 * That stamp is load-bearing, not cosmetic: `lib/render-task-edit.js`'s
 * `renderStateControl` preselects the current option via
 * `String(state.id) === currentId` FIRST and only falls back to matching on
 * NAME. Jira's real per-workflow status names are free text ("Ready for
 * QA") and `states()` now returns the project's own real statuses (LIN-2018)
 * — but the id is what makes the match exact rather than name-coincidental,
 * so without it a custom workflow's status could still miss, the browser
 * would default the `<select>` to its first option, and a title-only save
 * would silently regress the issue's status. `id` is `null` only when the
 * upstream status genuinely carries none (defensive — real Jira REST
 * responses always include one), in which case the control degrades
 * gracefully to matching on name instead.
 */
export function jiraStatusToCanonical(issue = {}) {
  const status = issue?.fields?.status
  const name = status?.name || 'Unknown'
  const id = status?.id != null ? String(status.id) : null
  return { id, name, type: jiraStatusToType(status, issue?.fields?.resolution) }
}

// -----------------------------------------------------------------------------
// Inverse mapping (LIN-2155) — canonical state.type -> the Jira statusCategory
// NAME a JQL `statusCategory = "..."` clause matches on (JQL matches the
// category's display name, not its wire `key` above). Only the three Jira
// CATEGORIES are present; backlog/canceled/duplicate are deliberately absent —
// Jira has no such category, so they are not tiers of their own: a backlog
// status rides the To Do tier and a canceled/duplicate one the Done tier, and
// `jiraStatusToType` tells them apart after the fetch (LIN-4642; see the block
// comment above it). This is the ONE place a Jira category literal
// is written — the tiered-fetch query builder below reads through it rather
// than duplicating the strings inline.
// -----------------------------------------------------------------------------
export const CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY = {
  started: 'In Progress',
  unstarted: 'To Do',
  completed: 'Done',
}

/**
 * Tier order for a Jira status-scoped walk (LIN-2155), driven from canonical
 * `STATE_ORDER` (lib/providers/models.js) rather than a literal array, so the
 * tier list cannot drift from the canonical ordering it mirrors. Filtered to
 * the three types that are Jira CATEGORIES (each one JQL tier) — `=> ['started',
 * 'unstarted', 'completed']`. Backlog, canceled and duplicate are reachable
 * since LIN-4642, but ride the To Do / Done tiers rather than having their own.
 * Exported so the mapping is unit-testable in isolation (mirrors
 * `isEpicParent`/`jiraStatusToCanonical`).
 */
export function jiraCategoryTierOrder() {
  return Object.keys(STATE_ORDER)
    .filter(type => type in CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY)
    .sort((a, b) => STATE_ORDER[a] - STATE_ORDER[b])
}

// -----------------------------------------------------------------------------
// ADF (Atlassian Document Format) <-> Markdown codec — extracted to ./adf.js
// (LIN-2399, mechanical extraction of the self-contained ~800-line codec
// formerly here, LIN-2378 code quality review finding F3). This module reaches
// it only through the three imports below.
// -----------------------------------------------------------------------------


// -----------------------------------------------------------------------------
// The exact `fields` a JQL search must request (LIN-1885 beat 1 review
// blocker) — `/rest/api/3/search/jql` returns only issue IDs by default, so
// every field `_toCanonicalIssue`/`fetchIssueContext` reads off `jira.fields`
// below MUST be listed here or it silently comes back `undefined`. Verified
// against both read sites by hand at beat time; keep this list and those two
// functions in lockstep.
// -----------------------------------------------------------------------------
export const JIRA_ISSUE_FIELDS = [
  'summary', 'status', 'description', 'project', 'parent', 'issuetype',
  'assignee', 'labels', 'created', 'updated', 'duedate', 'resolutiondate', 'priority',
  // LIN-4642: `jiraStatusToType` reads the resolution so a Done-status issue
  // closed Won't Do / Duplicate reads canceled / duplicate, not completed.
  'resolution',
]

// -----------------------------------------------------------------------------
// Jira priority -> Harbour's priority scale (LIN-4641). Harbour's `priority` is
// Linear's native 0-4 scale (0 = No priority, 1 = Urgent, 2 = High, 3 = Medium,
// 4 = Low); Home's Up next label and ranking, the wire's `priorityLevel`
// (lib/proxy-wire.js) and the prompts all read that one number, so a Jira
// issue lands on it here and nothing downstream needs a Jira branch.
//
// Jira ships two built-in priority sets, each five deep with fixed ids 1-5:
// Cloud's Highest/High/Medium/Low/Lowest and the older Server/Data Center
// Blocker/Critical/Major/Minor/Trivial. Both line up on the same id order, so
// they share one mapping; Jira's fifth level (Lowest/Trivial) has no slot
// below Low on Harbour's scale and folds into Low.
//   - The NAME is read first, case-insensitively, so a built-in name means the
//     same on any tenant.
//   - The built-in ID (1-5) is the fallback, so a tenant that renamed a
//     built-in priority (say "Highest" to "P1") still lands where Jira itself
//     ranks it.
//   - Anything else (a priority the tenant added itself, id 10000+, under a
//     name of its own) has no meaning Harbour can read off the issue, and
//     reads as 0 / No priority rather than a guess. So does an issue with no
//     priority at all.
// -----------------------------------------------------------------------------
const JIRA_PRIORITY_BY_NAME = new Map([
  ['highest', 1], ['blocker', 1],
  ['high', 2], ['critical', 2],
  ['medium', 3], ['major', 3],
  ['low', 4], ['minor', 4],
  ['lowest', 4], ['trivial', 4],
])
const JIRA_PRIORITY_BY_BUILTIN_ID = new Map([['1', 1], ['2', 2], ['3', 3], ['4', 4], ['5', 4]])

/**
 * A Jira `fields.priority` object (`{ id, name }`) on Harbour's 0-4 priority
 * scale (see the block comment above). Never throws: a missing or malformed
 * priority is 0.
 * @param {{id?: string|number, name?: string}|null|undefined} priority
 * @returns {0|1|2|3|4}
 */
export function jiraPriorityToHarbour(priority) {
  if (!priority || typeof priority !== 'object') return 0
  const byName = typeof priority.name === 'string' ? JIRA_PRIORITY_BY_NAME.get(priority.name.trim().toLowerCase()) : undefined
  if (byName) return byName
  return JIRA_PRIORITY_BY_BUILTIN_ID.get(String(priority.id ?? '')) ?? 0
}

// -----------------------------------------------------------------------------
// Epic vs. subtask parent detection (LIN-2011) — the signal `_toCanonicalIssue`
// routes an issue's canonical `project` (epic) vs `parent` (native subtask) on.
// -----------------------------------------------------------------------------

/**
 * True when a Jira `issuetype` object identifies an EPIC. `hierarchyLevel`
 * (Jira's own structural epic marker, `1` for the Epic level) is preferred
 * when present; `name === 'Epic'` is the fallback for a tenant/response shape
 * that omits it. Never throws — a missing/malformed `issuetype` reads as "not
 * an epic" rather than guessing.
 */
function issuetypeIsEpic(issuetype) {
  if (!issuetype || typeof issuetype !== 'object') return false
  const level = issuetype.hierarchyLevel
  if (level != null) return level === 1
  return issuetype.name === 'Epic'
}

/**
 * True when a Jira issue's `fields.parent` link points at an EPIC rather than
 * a native subtask's story/task parent. Jira's parent-link representation
 * nests `fields.issuetype` on `fields.parent` regardless of the requested
 * field list, so no extra field request is needed to read it here. Exported
 * for unit coverage (mirrors `jiraStatusToCanonical`).
 */
export function isEpicParent(parentField) {
  return issuetypeIsEpic(parentField?.fields?.issuetype)
}

/** `key`/`id` -> epic issue, for resolving a legacy Epic Link value (a bare issue key) to the epic it names, with no extra HTTP call when the epic is already part of the same batch (LIN-2011 Surface D). */
function buildEpicByKey(epics) {
  const map = new Map()
  for (const epic of epics) {
    if (epic.key) map.set(epic.key, epic)
    if (epic.id) map.set(epic.id, epic)
  }
  return map
}

/**
 * Normalizes a legacy "Epic Link" custom-field VALUE to a bare key/id string
 * for lookup against `epicByKey`/`getIssue` (LIN-2011 review L3). Real Jira
 * Cloud tenants store this as a bare string (an issue key like `'CMP-1'`, or
 * occasionally the numeric id as a string) — both pass through unchanged.
 * An object shape (`{key: 'CMP-1'}`) and a bare number have both been
 * observed on some legacy/company-managed exports; both are coerced to the
 * string the lookup expects. Anything else (or absent) is not a value this
 * field can meaningfully carry, and resolves to `null` — never throws, and
 * never a silent wrong-key lookup.
 */
function normalizeEpicLinkValue(value) {
  if (typeof value === 'string') return value || null
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object' && typeof value.key === 'string') return value.key
  return null
}

/**
 * Jira's known custom-field schema type for the legacy company-managed
 * "Epic Link" field (pre-migration to native `parent`) — matched ALONGSIDE
 * the field's display name, since a tenant could rename the field but not
 * its schema type.
 */
const EPIC_LINK_FIELD_SCHEMA_CUSTOM = 'com.pyxis.greenhopper.jira:gh-epic-link'

// -----------------------------------------------------------------------------
// Tiered Jira fetch (LIN-2155) — replaces the single capped
// `project in (...) ORDER BY key ASC` walk, which returned the OLDEST
// DEFAULT_SEARCH_CAP issues (Jira keys are creation-sequence) and so could
// starve in-progress coverage on a large project. Every tier below is
// project-scoped (LIN-1885 beat 1 review finding #2 — bounds a dashboard
// render to the site's own projects) and ends `, key ASC`: Atlassian breaks a
// sort tie by internal docid, so a non-unique ORDER BY can duplicate/skip
// rows across `nextPageToken` pages.
// -----------------------------------------------------------------------------

// Plan-time tuning defaults (not scope questions — numeric budgets are
// adjustable without reopening LIN-2155's scope). Only the in-progress cap is
// a failure-level condition by default (see `_epicsForProjects`; `allowCut`
// lets a caller take the cut read instead, LIN-4657); the others are ordinary
// per-tier truncation, each named in `cappedTiers` when hit.
const IN_PROGRESS_SAFETY_CAP = 2000
const TODO_TIER_CAP = 200
const DONE_RECENT_CAP = 200
const EPIC_TIER_CAP = 500
// LIN-4657: the signed-in person's own open tasks (the `mine` pass). The site-wide to-do and done passes keep only the
// newest 200 each, so a person's older open task fell out of the read before the in-memory `?assignee=me` cut ran.
// 500 is the client's own DEFAULT_SEARCH_CAP: ten times a heavy personal open load (~50), while one person's tasks
// cost one 50-issue page in the usual case and ten at worst. Hitting it is named (`mine` in `cappedTiers`), never silent.
const MINE_TIER_CAP = DEFAULT_SEARCH_CAP

/**
 * The fixed names a read's passes report in `cappedTiers` and `failedTiers` (LIN-4648, LIN-4657). `projects` is the
 * `listAllProjects` walk behind an unscoped `fetchProjects`, capped at the client's 500. Exported for tests and readers.
 */
const TIER = Object.freeze({
  inProgress: 'in-progress',
  toDo: 'to-do',
  done: 'done',
  epics: 'epics',
  mine: 'mine',
  projects: 'projects',
})
export const JIRA_READ_TIERS = Object.freeze(Object.values(TIER))

/**
 * LIN-4658: how many tasks each pass keeps at most, by its fixed name: what a page's notice names when a pass is in
 * `cappedTiers` ("only the 200 most recently updated to-do tasks"). The numbers are the constants above, so the notice
 * can never name a limit the read does not use. Carried on the provider as `readTierCaps`.
 */
export const JIRA_TIER_CAPS = Object.freeze({
  [TIER.inProgress]: IN_PROGRESS_SAFETY_CAP,
  [TIER.toDo]: TODO_TIER_CAP,
  [TIER.done]: DONE_RECENT_CAP,
  [TIER.epics]: EPIC_TIER_CAP,
  [TIER.mine]: MINE_TIER_CAP,
  [TIER.projects]: DEFAULT_PROJECT_CAP,
})

/**
 * One tier's JQL: `project in (...) AND statusCategory = "<name>" [AND extra]
 * ORDER BY <orderBy>`. `statusCategoryName` is always read through
 * `CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY` by the caller — no Jira category
 * literal is written into this builder (LIN-2155 plan constraint).
 */
function tierJql(projectKeys, statusCategoryName, { extra, orderBy } = {}) {
  const keys = projectKeys.filter(Boolean)
  if (!keys.length) return null
  const list = keys.map(key => `"${key}"`).join(',')
  const clauses = [`project in (${list})`, `statusCategory = "${statusCategoryName}"`, extra].filter(Boolean)
  return `${clauses.join(' AND ')} ORDER BY ${orderBy || 'key ASC'}`
}

/**
 * The `mine` pass's JQL (LIN-4657): the signed-in person's open tasks in the same projects as every other pass, newest
 * first. `assignee = currentUser()` is resolved by Jira from the credential making the call, so no account id is
 * written here. Open is "not in the Done category", read through `CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY`.
 */
function mineTierJql(projectKeys) {
  const keys = projectKeys.filter(Boolean)
  if (!keys.length) return null
  const list = keys.map(key => `"${key}"`).join(',')
  const done = CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY.completed
  return `project in (${list}) AND assignee = currentUser() AND statusCategory != "${done}" ORDER BY updated DESC, key ASC`
}

/** The epics tier's own JQL — `issuetype = Epic`, not a `statusCategory`, so it is built separately from `tierJql`. */
function epicsTierJql(projectKeys) {
  const keys = projectKeys.filter(Boolean)
  if (!keys.length) return null
  const list = keys.map(key => `"${key}"`).join(',')
  return `project in (${list}) AND issuetype = Epic ORDER BY key ASC`
}

/**
 * Thrown when the in-progress tier itself hits its safety cap (LIN-2155) —
 * treated as a failure-level condition, not ordinary truncation: the tier's
 * whole purpose is an unconditional guarantee, and a capped "guarantee" is
 * not one. Propagates out of `fetchProjects` unchanged, exactly like any
 * other in-progress-tier failure (D7 — fail whole, never silently partial).
 * A caller that passes `allowCut: true` (LIN-4657) takes the cut read instead,
 * named in `cappedTiers`, so the cut is never silent either.
 * Exported for unit coverage.
 */
export class JiraInProgressCapExceededError extends Error {
  constructor(jql, cap) {
    super(`Jira in-progress tier hit its ${cap}-issue safety cap (jql: ${jql}) — the in-progress guarantee cannot be honored`)
    this.name = 'JiraInProgressCapExceededError'
  }
}

/** Best-effort human org name from a Jira site URL, for the dashboard header. */
function orgNameFromSite(site) {
  if (!site) return 'Jira'
  try {
    return new URL(site).hostname.replace(/\.atlassian\.net$/, '') || 'Jira'
  } catch {
    return 'Jira'
  }
}

// -----------------------------------------------------------------------------
// Issue links → the proxy's relations (LIN-4645).
// -----------------------------------------------------------------------------

/** The cap on a subtask walk (`_subtasks`): the real client's own default, imported so the two cannot drift. */
export const JIRA_DETAIL_CHILD_CAP = DEFAULT_SEARCH_CAP

/**
 * Atlassian's default link types (by `type.name`) → the proxy's relation
 * vocabulary (Linear's: `blocks`, `duplicate`, `related`).
 */
const JIRA_LINK_TYPE_TO_CANONICAL = { Blocks: 'blocks', Duplicate: 'duplicate', Relates: 'related' }

/**
 * A Jira comment as Harbour reads it: Markdown body, author name, and the author's
 * account id as `authorId` (LIN-4535, the key lib/comment-ingest.js matches). The one
 * mapping behind fetchIssueComments, createComment and issueDetail.
 */
function jiraComment(c) {
  return {
    id: String(c.id),
    body: adfToMarkdown(c.body),
    createdAt: c.created,
    user: c.author?.displayName || 'jira',
    authorId: c.author?.accountId || null,
  }
}

/** A linked or child issue as the proxy's `{ id, identifier, title, state }` ref. */
function jiraIssueRef(stub) {
  return {
    id: stub?.id ?? null,
    identifier: stub?.key ?? null,
    title: stub?.fields?.summary || '',
    state: jiraStatusToCanonical(stub),
  }
}

/**
 * Jira `fields.issuelinks` → `{ relations: { nodes }, inverseRelations: { nodes } }`,
 * read the way Linear's model is read: `type` always names the link from its
 * SOURCE to its TARGET. A relation is "this <type> relatedIssue"; an inverse
 * relation is "issue <type> this".
 *
 * Jira puts the other issue on the side it sits: `outwardIssue` means "this
 * <outward phrase> other" (this is the source), so it is a relation;
 * `inwardIssue` means "this <inward phrase> other", i.e. "other <outward
 * phrase> this" (other is the source), so it is an inverse relation. Both
 * directions therefore take the OUTWARD verb: "B blocks A" lands on A as an
 * inverse `blocks` with `issue: B`, exactly as Linear reports it.
 *
 * Exported for unit coverage. A default type maps to its canonical word; any
 * other type (Cloners, a site's own) keeps its outward phrase ("clones"), then
 * its name, so a link is never dropped for an unfamiliar word. Only a link that
 * names no other issue at all is skipped, as there is nothing to point at.
 */
export function jiraIssueLinks(issuelinks) {
  const relations = []
  const inverseRelations = []
  for (const link of Array.isArray(issuelinks) ? issuelinks : []) {
    const type = JIRA_LINK_TYPE_TO_CANONICAL[link?.type?.name] || link?.type?.outward || link?.type?.name || 'related'
    const id = link?.id != null ? String(link.id) : null
    if (link?.outwardIssue) relations.push({ id, type, relatedIssue: jiraIssueRef(link.outwardIssue) })
    else if (link?.inwardIssue) inverseRelations.push({ id, type, issue: jiraIssueRef(link.inwardIssue) })
  }
  return { relations: { nodes: relations }, inverseRelations: { nodes: inverseRelations } }
}

/**
 * The issues blocking this one, in the provider-neutral `blockedBy` shape Linear's
 * and Local's contexts carry (LIN-3309): each inverse `blocks` relation from
 * `jiraIssueLinks` ("B blocks this"), as `{ identifier, title, state: { name, type } }`.
 * Reusing the one link mapper keeps the direction rule in one place (LIN-4645).
 */
function jiraBlockedBy(issuelinks) {
  return jiraIssueLinks(issuelinks).inverseRelations.nodes
    .filter(r => r.type === 'blocks')
    .map(({ issue }) => ({
      identifier: issue.identifier,
      title: issue.title,
      state: { name: issue.state?.name ?? null, type: issue.state?.type ?? null },
    }))
}

/**
 * The context's `parent`, Linear's `{ id, identifier, title, state, description }`
 * (LIN-4667). The parent's own read (`parentJira`) is authoritative; when it failed
 * (null), the task's nested `fields.parent` supplies the title and status, so the
 * parent is never `title: null` where Jira nested a summary, and the description is
 * left off rather than invented (LIN-3378). A nested parent with no status reads
 * `state: null` (no "Unknown" is claimed as a status).
 */
function contextParent(nestedParent, parentJira) {
  const read = parentJira || nestedParent
  const description = parentJira ? adfToMarkdown(parentJira.fields?.description) : ''
  return {
    id: read.id ?? nestedParent.id,
    identifier: read.key ?? nestedParent.key,
    title: read.fields?.summary || null,
    state: read.fields?.status ? jiraStatusToCanonical(read) : null,
    ...(description ? { description } : {}),
  }
}

/** Jira's `fields.attachment` as the collector's formal nodes: the Jira attachment id, its file name, its content URL. */
function jiraAttachmentNodes(attachments) {
  return (Array.isArray(attachments) ? attachments : [])
    .filter(a => a && a.id != null)
    .map(a => ({ id: String(a.id), title: a.filename || null, url: a.content || null, contentType: a.mimeType || null }))
}

/**
 * The context's `attachments` (LIN-4667), Linear's shape: the task's own through the
 * shared collector (`collectIssueAttachments`: `att:` handles for `fields.attachment`,
 * plus the upload links in the description), then the parent's tagged inherited
 * (`mergeAncestorAttachments`, nearest owner wins on a shared handle). Jira's chain
 * of non-epic parents is one hop, so the parent read is the whole ancestor walk; a
 * failed parent read (null) inherits nothing. An epic is the project, not an
 * ancestor, as in Linear.
 */
function contextAttachments(description, attachments, parentJira) {
  const own = collectIssueAttachments({ description, formalAttachmentNodes: jiraAttachmentNodes(attachments) })
  const ancestors = parentJira
    ? [{
      identifier: parentJira.key,
      title: parentJira.fields?.summary || null,
      description: adfToMarkdown(parentJira.fields?.description),
      attachments: jiraAttachmentNodes(parentJira.fields?.attachment),
    }]
    : []
  return mergeAncestorAttachments(own, ancestors)
}

/** Related work's order, Linear's: in-progress, to-do, backlog, done, canceled (`getStateOrder`; unknown sorts as backlog). */
function byStateOrder(a, b) {
  return (getStateOrder(a.state?.type) ?? 2) - (getStateOrder(b.state?.type) ?? 2)
}

/** An epic issue as the context's `project` (LIN-4667): its summary as the name, its ADF description as Markdown. */
function epicAsContextProject(epic) {
  return { name: epic.fields?.summary || null, description: adfToMarkdown(epic.fields?.description) || null }
}

export class JiraProvider extends ProviderInterface {
  /**
   * @param {{ client?: object, clientFactory?: (credential: {email,apiToken,site}) => object, site?: string }} [opts]
   *   client        — boot-configured REST boundary (unit-test / single-tenant DI path).
   *   clientFactory — test/DI seam: builds the PER-REQUEST client from a Basic-auth
   *                   credential. Production leaves it unset, so `_clientForCredential`
   *                   mints a real createJiraClient; tests inject the fake.
   *   site          — default tenant base URL: getCreateTaskUrl's create-dialog link
   *                   (since LIN-4451 only the `ui.write` gate, not the "+ Add task"
   *                   target) and `_resolveSite`'s fallback when a scope carries no
   *                   site — mirrors GitHubProvider's single-default-repo limitation.
   */
  constructor({ client, clientFactory, site } = {}) {
    super()
    this.name = 'jira'
    // LIN-4648: a page may be served from a held copy of this provider's read (lib/task-facts-holder.js). Declared only
    // where the read reports why it was truncated (`failedTiers`) and ignores `slim`, so one copy serves Home, Backlog,
    // Search and "see more" alike. Every other provider's pages read live.
    this.pageCopy = true
    // LIN-4658: each pass's limit by name, read by the page notice (lib/components/read-notice.js). Its `mine` entry also
    // says this read has a pass for the signed-in person's own open tasks, so the notice may say whether they are all there.
    this.readTierCaps = JIRA_TIER_CAPS
    this.client = client || null
    this.clientFactory = clientFactory || null
    this.site = site || null
  }

  /** Boot-time DI, mirroring LocalProvider.configure({ store }) / GitHubProvider.configure. */
  configure({ client, clientFactory, site } = {}) {
    if (client) this.client = client
    if (clientFactory) this.clientFactory = clientFactory
    if (site) this.site = site
    return this
  }

  _requireClient() {
    if (!this.client) {
      throw new Error('JiraProvider: client not configured (call configure({ client }) at boot)')
    }
    return this.client
  }

  /**
   * Resolve the REST client for a single read call. `scope` is one of the two
   * Jira credential shapes (both produced by `getWorkspaceCallScope` /
   * `getBindingCallScope`), or absent, falling back to the boot-configured
   * `client` (unit tests / DI):
   *
   *   - Basic (Phase 1, LIN-1885): `{ email, apiToken, site }`
   *   - OAuth 3LO (Phase 3, LIN-1887): `{ authType: 'oauth', accessToken, cloudId, site }`
   *
   * Discriminated on `authType`, so the Phase 1 shape — validated in production
   * on 2026-08-07 and still live — takes a byte-identical path.
   *
   * Both arms FAIL CLOSED and loudly on a missing field. That is load-bearing
   * beyond hygiene: `getWorkspaceCallScope` (LIN-1887 Step 6) now returns no
   * scope at all rather than guessing when a workspace has several Jira bindings
   * and the mirrored token matches none of them, and this throw is what turns
   * that refusal into a visible failure instead of a silent call against the
   * boot-configured default client.
   *
   * @param {{authType?: string, email?: string, apiToken?: string, accessToken?: string, cloudId?: string, site?: string}} [scope]
   * @returns {object}
   */
  _clientFor(scope) {
    if (scope && typeof scope === 'object') {
      if (scope.ambiguousCallScope) {
        throw new Error('JiraProvider: this workspace has several Jira bindings and the active one could not be identified — refusing to guess which site to call')
      }
      if (scope.authType === 'oauth') {
        const { accessToken, cloudId, site } = scope
        if (!accessToken || !cloudId) {
          throw new Error('JiraProvider: OAuth credential is missing accessToken/cloudId (cannot build a request-time client)')
        }
        return this._clientForCredential({ authType: 'oauth', accessToken, cloudId, site })
      }
      const { email, apiToken, site } = scope
      if (!apiToken || !site) {
        throw new Error('JiraProvider: credential is missing apiToken/site (cannot build a request-time client)')
      }
      return this._clientForCredential({ email, apiToken, site })
    }
    return this._requireClient()
  }

  /** Per-credential REST client — a real createJiraClient in production, the injected fake in tests. */
  _clientForCredential(credential) {
    return this.clientFactory ? this.clientFactory(credential) : createJiraClient(credential)
  }

  /** The tenant base URL for this call — the per-call scope's `site`, else the boot default. */
  _resolveSite(scope) {
    const site = (scope && typeof scope === 'object' ? scope.site : null) || this.site
    return site ? String(site).replace(/\/+$/, '') : null
  }

  // ---------------------------------------------------------------------------
  // Shape mapping: Jira REST issue/project → canonical shapes.
  // ---------------------------------------------------------------------------

  /**
   * `epicContext` (LIN-2011) is the epic-link resolution state a caller
   * gathered up front — never re-fetched here, so this stays synchronous and
   * side-effect-free like every other shape mapper in this file:
   *   - `epicLinkFieldId` — the discovered company-managed legacy "Epic Link"
   *     custom field id, or `null`/absent when none exists on this tenant
   *     (the common case).
   *   - `epicByKey` — a `key`/`id` -> epic issue map for resolving that
   *     field's value with no extra HTTP call (built from the same batch by
   *     `fetchProjects`, or a one-entry map a single-issue read resolved via
   *     one bounded `getIssue` call — see `_resolveLegacyEpicContext`).
   */
  _toCanonicalIssue(jira, site, { epicLinkFieldId, epicByKey } = {}) {
    const fields = jira.fields || {}
    // One mapping decides both the state and whether the issue counts as
    // completed (LIN-4642): a canceled/duplicate issue is terminal but carries
    // no completedAt, the way Linear's cancelled issues read.
    const state = jiraStatusToCanonical(jira)
    const priority = jiraPriorityToHarbour(fields.priority)

    // Epic vs. subtask parent routing (LIN-2011, LIN-2007 ruling: epic ->
    // canonical project). Three cases, in priority order:
    //   1. `fields.parent` is an EPIC (team-managed, or an already-migrated
    //      company-managed tenant) -> canonical `project`; `parent` stays
    //      null (an epic is not a subtask-parent).
    //   2. `fields.parent` is present but NOT an epic -> unchanged native
    //      one-level subtask mapping (Phase 1 behavior).
    //   3. `fields.parent` is absent -> fall back to the legacy
    //      company-managed "Epic Link" custom field, when one was
    //      discovered and is populated on this issue; otherwise no project.
    // Accepted limitation, deliberately not implemented this phase: a
    // subtask's own `project` is not back-filled from its parent STORY's
    // epic (that would need a second hop) — a subtask surfaces with no
    // project even when its parent story has one, matching Phase 1's
    // existing "children render nested, not independently grouped" pattern.
    let parent = null
    let project = null
    if (fields.parent && isEpicParent(fields.parent)) {
      project = { id: fields.parent.id, name: fields.parent.fields?.summary || null }
    } else if (fields.parent) {
      parent = { id: fields.parent.id, identifier: fields.parent.key }
    } else if (epicLinkFieldId) {
      const epicKey = normalizeEpicLinkValue(fields[epicLinkFieldId])
      const epic = epicKey ? epicByKey?.get(epicKey) : null
      if (epic) project = { id: epic.id, name: epic.fields?.summary || null }
    }

    return {
      source: SOURCE_JIRA, // provenance stamp (LIN-561)
      id: jira.id, // the immutable issue id is the opaque identity; `key` is human-readable only
      identifier: jira.key,
      title: fields.summary || '',
      description: adfToMarkdown(fields.description),
      estimate: null, // capability: estimates:false (story-point mapping, LIN-1888)
      // Jira's priority on Harbour's scale (LIN-4641), named the way Linear's
      // `priorityLabel` names it so the agent API reads the same for both.
      // Read-only: writing it back to Jira is separate work (D3 below).
      priority,
      priorityLabel: PRIORITY_LABELS[priority],
      sortOrder: 0,
      createdAt: fields.created || null,
      // LIN-4657: Jira's last-change time, so recent activity (lib/tree.js buildRecentActivityForest) can show an
      // edit as edited. Read only because `updated` is in JIRA_ISSUE_FIELDS; a search returns no field it was not asked for.
      updatedAt: fields.updated || null,
      dueDate: fields.duedate || null,
      completedAt: state.type === 'completed' ? (fields.resolutiondate || null) : null,
      url: site && jira.key ? `${site}/browse/${jira.key}` : null,
      parent,
      project,
      // The issue's owning TEAM (LIN-2018) — a Jira project surfaced as a
      // canonical team, id = project key (falls back to the numeric project
      // id only if a key is somehow absent). MUST use the same precedence
      // `issueWriteGuard` below already uses (`project.key || project.id`) —
      // read and write have to agree on what a Jira "team id" is, or
      // `routes/task-edit.js`'s `loadStates(..., issue.team.id)` would ask
      // `states()` about a different scope than a PATCH would resolve
      // against. Without this stamp `teamId` was always null for Jira
      // (`lib/proxy-wire.js`'s flat mirror only fires when `team` is set).
      // NOTE: this is the native Jira PROJECT, unrelated to the epic-derived
      // canonical `project` above since LIN-2011 — the two are independent
      // hierarchy levels that happen to share Jira's own "project" word.
      team: fields.project ? { id: String(fields.project.key || fields.project.id), name: fields.project.name } : null,
      state,
      assignee: fields.assignee ? { name: fields.assignee.displayName } : null,
      labels: { nodes: (fields.labels || []).map(name => ({ name })) },
      // Empty on the dashboard shape: issue links reach only the agent API's
      // issueDetail/relations, which fill them through jiraIssueLinks (LIN-4645).
      relations: { nodes: [] },
    }
  }

  /**
   * `url` is the user-FACING "View in Jira →" link (`lib/render.js` renders
   * canonical `project.url` as the detail link), so it must be the browsable
   * project page — NOT `project.self`, which is the REST *resource* URL
   * (`.../rest/api/3/project/10000`, raw JSON) — that was LIN-1885 beat 2
   * review finding #4. Mirrors GitHub's `milestone.html_url` (a distinct
   * browsable link, not its REST `url`).
   */
  _toCanonicalProject(project, site) {
    return {
      id: project.id,
      name: project.name,
      content: null,
      url: site && project.key ? `${site}/browse/${project.key}` : null,
      sortOrder: 0,
    }
  }

  /**
   * An EPIC issue → the canonical PROJECT shape (LIN-2011, LIN-2007 ruling) —
   * mirrors `_toCanonicalProject`'s shape, sourced from an issue rather than a
   * Jira project object. `url` is the epic's own browsable issue page (an
   * epic has no separate "project page" the way a Jira project does).
   */
  _epicToCanonicalProject(epicIssue, site) {
    return {
      id: epicIssue.id,
      name: epicIssue.fields?.summary || null,
      content: null,
      url: site && epicIssue.key ? `${site}/browse/${epicIssue.key}` : null,
      sortOrder: 0,
    }
  }

  /**
   * The shared tiered-fetch walk behind `fetchProjects`/`fetchProjectsList`
   * (LIN-2011 Surface C; rebuilt for LIN-2155) — both need the SAME
   * project-scoped search to derive canonical `projects` from EPICS rather
   * than from Jira project objects, so the JQL construction, the legacy
   * field-id discovery, and the truncation read live here once rather than
   * duplicated per caller.
   *
   * LIN-2155: replaces the single capped `project in (...) ORDER BY key ASC`
   * walk (which kept the OLDEST `DEFAULT_SEARCH_CAP` issues — Jira keys are
   * creation-sequence — and so could return zero in-progress issues on a
   * large project) with SEQUENTIAL status-scoped passes, run in
   * `jiraCategoryTierOrder()`'s order (in-progress, to-do, done), then an
   * epics pass and, since LIN-4657, a `mine` pass: the signed-in person's own
   * open tasks in the same projects, so none of theirs falls outside the
   * site-wide to-do/done caps however old it is. Sequential, not `Promise.all`
   * — pagination already runs serially against the shared per-tenant burst
   * bucket (client.js), and a parallel walk here is the same "one bad script"
   * pattern.
   *
   * Partial-failure rule (D7): if the in-progress pass throws, the render
   * fails whole. If it hits its own `IN_PROGRESS_SAFETY_CAP`, the default is
   * the same (`JiraInProgressCapExceededError`); a caller passing
   * `allowCut: true` (LIN-4657) instead gets the newest
   * `IN_PROGRESS_SAFETY_CAP` in-progress tasks (the pass orders `updated DESC`)
   * with `in-progress` named in `cappedTiers`. If a LOWER pass (to-do, done,
   * epics, mine) throws after in-progress succeeded, this renders whatever
   * arrived from the others and names the pass in `failedTiers` — a
   * backlog/done/epics/mine hiccup must not discard a good in-progress result.
   *
   * What a read cut is reported by name, apart from what failed (LIN-4648,
   * LIN-4657): `cappedTiers` lists the passes whose raw array came back
   * `.truncated` (read BEFORE any `.filter()`/`.map()` — those return a fresh
   * array and silently drop a custom array property, the LIN-2033 hazard);
   * `failedTiers` lists the passes that threw. A pass is in one or neither,
   * never both. `truncated` (LIN-2006) keeps its meaning for every current
   * consumer: true when any pass here was capped or failed.
   *
   * Merge/dedupe by issue id: tier overlap is real, not hypothetical — an
   * epic whose own status is in-progress matches both the in-progress tier
   * and the epics tier. Tier-priority order decides which copy survives; it
   * is byte-identical either way.
   *
   * LIN-2011 re-review finding F3: an issue's `fields.parent` can point at an
   * epic that is NOT itself part of this batch — a cross-project parent link
   * (a team-scoped read only walks one Jira project, but Jira permits a
   * parent in a different project) or a truncation-order mismatch.
   * `_toCanonicalIssue` still stamps that issue's canonical `project`
   * straight off `fields.parent`, but `fetchProjects`/`fetchProjectsList`
   * only turn `epics` into canonical `projects` — a project id with no
   * matching entry is silently dropped by `server.js`'s `projects.map(p =>
   * forest.get(p.id) ...)` walk. Below, any epic referenced by a merged
   * issue but absent from `epics` is synthesized into it from that same
   * dangling `fields.parent` reference — which already carries the exact
   * `{id, key, fields: {summary}}` shape `_epicToCanonicalProject` needs, so
   * this costs no extra HTTP call.
   * @param {object} client
   * @param {Array} projects
   * @param {{allowCut?: boolean}} [opts] - `allowCut` (LIN-4657): take an in-progress pass cut at its cap rather than throw
   * @returns {Promise<{issues: Array, epics: Array, truncated: boolean, cappedTiers: string[], failedTiers: string[], epicLinkFieldId: string|null}>}
   */
  async _epicsForProjects(client, projects, { allowCut = false } = {}) {
    const keys = projects.map(p => p.key).filter(Boolean)
    if (!keys.length) return { issues: [], epics: [], truncated: false, cappedTiers: [], failedTiers: [], epicLinkFieldId: null }

    const epicLinkFieldId = await this._resolveEpicLinkFieldId(client)
    const fields = [...JIRA_ISSUE_FIELDS, epicLinkFieldId].filter(Boolean)

    const [inProgressType, todoType, doneType] = jiraCategoryTierOrder()
    // LIN-4657: newest first (was `key ASC`), so a cut taken under `allowCut` keeps the most recently updated work;
    // `, key ASC` keeps the order total, so pagination neither duplicates nor skips a row.
    const inProgressJql = tierJql(keys, CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY[inProgressType], { orderBy: 'updated DESC, key ASC' })

    // In-progress: let a throw propagate — the guarantee is complete or
    // absent, never silently partial (D7).
    const inProgress = await client.searchAllIssues(inProgressJql, { fields, cap: IN_PROGRESS_SAFETY_CAP })
    if (inProgress.truncated && !allowCut) {
      // Hitting the safety cap means the in-progress guarantee itself broke
      // — an error-level condition (LIN-2155 scope), handled identically to
      // a thrown in-progress failure under D7. Only a caller that asked for
      // the cut read (`allowCut`, LIN-4657) gets it, with the cut named.
      throw new JiraInProgressCapExceededError(inProgressJql, IN_PROGRESS_SAFETY_CAP)
    }

    const lowerTiers = [
      {
        name: TIER.toDo,
        jql: tierJql(keys, CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY[todoType], { orderBy: 'updated DESC, key ASC' }),
        cap: TODO_TIER_CAP,
      },
      {
        name: TIER.done,
        jql: tierJql(keys, CANONICAL_TYPE_TO_JIRA_STATUS_CATEGORY[doneType], { orderBy: 'updated DESC, key ASC' }),
        cap: DONE_RECENT_CAP,
      },
      { name: TIER.epics, jql: epicsTierJql(keys), cap: EPIC_TIER_CAP },
      // LIN-4657: last, so it costs nothing ahead of the passes every reader needs; merged by id like the rest, so the
      // result's shape is unchanged and a task already read by another pass is not read twice into it.
      { name: TIER.mine, jql: mineTierJql(keys), cap: MINE_TIER_CAP },
    ]

    // LIN-4648: the tiers whose pass threw, by name. `truncated` still ORs a failed tier in, so a reader of the flag alone
    // sees no change; `failedTiers` lets a holder tell a capped read (held) from a failed one (never held, LIN-4500: a
    // read that can fail is never an empty success), and the page's notice (LIN-4658) says what failed apart from what was cut.
    const failedTiers = []
    const lowerResults = []
    for (const tier of lowerTiers) {
      // Serial — shared per-tenant burst bucket (client.js), same discipline
      // as pagination itself.
      try {
        lowerResults.push(await client.searchAllIssues(tier.jql, { fields, cap: tier.cap }))
      } catch (err) {
        console.warn(`Jira tiered fetch: ${tier.name} pass failed, rendering partial (${err.message})`)
        failedTiers.push(tier.name)
        lowerResults.push([])
      }
    }

    const rawTiers = [inProgress, ...lowerResults]
    // LIN-4657: each pass whose raw array was cut at its cap, by name, read before any map or filter. A failed pass
    // pushed an empty array above, which is never `.truncated`, so a pass is never both capped and failed.
    const tierNames = [TIER.inProgress, ...lowerTiers.map(t => t.name)]
    const cappedTiers = tierNames.filter((name, i) => !!rawTiers[i].truncated)
    const truncated = cappedTiers.length > 0 || failedTiers.length > 0

    const seen = new Set()
    const merged = []
    for (const tier of rawTiers) {
      for (const issue of tier) {
        if (seen.has(issue.id)) continue
        seen.add(issue.id)
        merged.push(issue)
      }
    }

    const epics = merged.filter(i => issuetypeIsEpic(i.fields?.issuetype))
    const epicIds = new Set(epics.map(e => e.id))
    for (const issue of merged) {
      const parent = issue.fields?.parent
      if (parent && isEpicParent(parent) && !epicIds.has(parent.id)) {
        epicIds.add(parent.id)
        epics.push(parent)
      }
    }
    return { issues: merged, epics, truncated, cappedTiers, failedTiers, epicLinkFieldId }
  }

  /**
   * Company-managed legacy "Epic Link" custom-field discovery (LIN-2011
   * Surface D). Team-managed tenants — and an already-migrated
   * company-managed tenant — carry the epic link natively in `fields.parent`
   * (`isEpicParent` above) and never need this; resolving to `null` here is
   * the EXPECTED common case, not an error. Per-call only (mirrors
   * `_clientFor(scope)`'s per-request construction) — no cross-request cache.
   */
  async _resolveEpicLinkFieldId(client) {
    const allFields = await client.listFields()
    const match = (allFields || []).find(
      f => f?.name === 'Epic Link' || f?.schema?.custom === EPIC_LINK_FIELD_SCHEMA_CUSTOM,
    )
    return match?.id || null
  }

  /**
   * The one-off legacy-epic resolution for a SINGLE-issue read (`fetchIssueFields`)
   * — bounded to at most one extra `getIssue` call, and only reached when the
   * issue genuinely needs it: no native `fields.parent` (LIN-2011 Surface D's
   * "single-issue title resolution"). A batch read (`fetchProjects`) never
   * calls this — it resolves the same case for free from the batch it already
   * fetched (`buildEpicByKey`).
   * @returns {Promise<{epicLinkFieldId?: string|null, epicByKey?: Map}>}
   */
  async _resolveLegacyEpicContext(client, jira) {
    if (jira.fields?.parent) return {}
    const epicLinkFieldId = await this._resolveEpicLinkFieldId(client)
    if (!epicLinkFieldId) return { epicLinkFieldId: null }
    const epicKey = normalizeEpicLinkValue(jira.fields?.[epicLinkFieldId])
    if (!epicKey) return { epicLinkFieldId }
    const epic = await client.getIssue(epicKey)
    if (!epic) return { epicLinkFieldId }
    return { epicLinkFieldId, epicByKey: buildEpicByKey([epic]) }
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Projects + issues for the dashboard, mirroring the GitHub/Local
   * `fetchProjects` shape. `scope` is the per-request Basic-auth credential.
   * Issues are fetched with a JQL scoped to the relevant project(s) (LIN-1885
   * beat 1 review finding #2) — projects must resolve first, so this is
   * sequential rather than the prior Promise.all; an unfiltered `ORDER BY key
   * ASC` is both unbounded (a full-tenant page walk) and, since the beat 1
   * migration to `/search/jql`, rejected outright (`400`) as a filterless
   * query. No projects → no scoped JQL to run, so issues short-circuits to [].
   *
   * `teamId` (LIN-2018) scopes the walk to ONE project — a Jira team id is a
   * project key. When present this reads STRICTLY LESS than the unscoped
   * path: one `getProject` instead of the full `listAllProjects` walk, then
   * each tier's JQL narrows to that single project (`project in ("KEY")`,
   * functionally `project = "KEY"` — `tierJql` builds this form and the fake
   * client's `matchJql` discriminates it). `truncated` (LIN-2006, LIN-2155)
   * is preserved on BOTH branches — OR-ed across every tier's raw array
   * before any `.map()`, same discipline on the unscoped path; a
   * single-project walk cannot itself be truncated at the project level
   * (there is only one).
   *
   * `projects` (LIN-2011) are derived from the EPICS found in this same
   * issues batch, not from the Jira project objects above — those still
   * scope the JQL and stamp canonical `team`, but no longer feed canonical
   * `project`. A Jira project that has no epic among its issues therefore
   * contributes no canonical project (an intentional consequence of the
   * epic-derivation redesign, not a bug).
   *
   * An epic itself is EXCLUDED from canonical `issues` (LIN-2011 review
   * finding F1) — it already surfaces as a canonical `project` above, and no
   * other provider ever renders a project as an issue too. Without this, an
   * epic (whose own `project` is null — an epic has no epic parent) fell
   * into `buildForest`'s "No Project" group and rendered twice: once as its
   * project header, once as an ungrouped row.
   * `failedTiers` (LIN-4648) names the lower tiers whose pass threw; `truncated` with an empty list is caps alone.
   * `cappedTiers` (LIN-4657) names the passes cut at their cap, from the fixed words in `JIRA_READ_TIERS`. It
   * includes `projects` when the unscoped `listAllProjects` walk hit its 500-project cap (read off the raw array before
   * any map). `truncated` keeps its meaning (any issue pass capped or failed), so a projects cut alone leaves it as it
   * was: every current consumer reads the same, and `cappedTiers` is where a reader learns of it.
   * `opts.allowCut` (LIN-4657): an in-progress pass past `IN_PROGRESS_SAFETY_CAP` returns the newest tasks with
   * `in-progress` in `cappedTiers` instead of throwing `JiraInProgressCapExceededError`. Absent or false, it throws.
   * `opts.slim` is ignored: the read is the same for every page, which the page copy (`pageCopy`) depends on.
   * @returns {Promise<{organizationName, projects, issues, truncated, cappedTiers, failedTiers}>}
   */
  async fetchProjects(scope, teamId = null, opts = {}) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const projects = teamId ? [await client.getProject(teamId)] : await client.listAllProjects()
    const projectsCapped = !teamId && !!projects.truncated
    const { issues, epics, truncated, cappedTiers, failedTiers, epicLinkFieldId } =
      await this._epicsForProjects(client, projects, { allowCut: !!opts?.allowCut })
    const epicByKey = buildEpicByKey(epics)
    return {
      organizationName: orgNameFromSite(site),
      projects: epics.map(e => this._epicToCanonicalProject(e, site)),
      issues: issues
        .filter(i => !issuetypeIsEpic(i.fields?.issuetype))
        .map(i => this._toCanonicalIssue(i, site, { epicLinkFieldId, epicByKey })),
      truncated,
      cappedTiers: projectsCapped ? [...cappedTiers, TIER.projects] : cappedTiers,
      failedTiers,
    }
  }

  /**
   * A Jira project surfaces as a canonical TEAM, id = project key (LIN-2018,
   * Option 2 of the LIN-2007 ruling) — `resolveTeamRef`
   * (`lib/proxy-ref-resolver.js`) already expects exactly this `{id, name,
   * key}` shape. Reuses `listAllProjects()` unchanged, so its existing
   * 500-project cap + `.truncated` console.warn (LIN-1885 re-review finding
   * #6) apply here too — nothing here widens or drops that cap.
   *
   * Independent of the canonical PROJECT level (LIN-2011 re-pointed that at
   * epics — see `fetchProjects`/`_epicToCanonicalProject`): a Jira project's
   * own numeric id is no longer surfaced as a canonical project anywhere, but
   * it keeps being the canonical TEAM id here, unaffected.
   *
   * `truncated` (LIN-2033 F1) is read off the raw `projects` array BEFORE
   * `.map()` — `listAllProjects()` stamps it as a custom property on the
   * array, which `.map()`'s fresh array would otherwise silently drop, the
   * same hazard `fetchProjects`/`_epicsForProjects` already guard against.
   * It is re-stamped on the RETURNED array for the same reason: `fetchTeams`
   * is a shared provider-interface method every other implementation returns
   * a plain array from, and every caller (`matchTeamId`/`requireTeamMembership`,
   * `resolveTeamRef`, `task-create.js`'s option-list loader, …) treats the
   * result as a bare array — switching Jira alone to `{teams, truncated}`
   * would break every one of them. Stamping preserves that contract while
   * still letting a caller that cares (`GET /api/proxy/teams`) read the flag
   * off the array it already has, exactly like `listAllProjects()` itself.
   * Surfacing it there is what lets a >500-project truncation be told apart
   * from a genuine non-match instead of `requireTeamMembership` reporting it
   * as "no team matches" (LIN-2006's failure class, reappearing here).
   */
  async fetchTeams(scope) {
    const client = this._clientFor(scope)
    const projects = await client.listAllProjects()
    const truncated = !!projects.truncated
    const teams = projects.map(p => ({ id: p.key, name: p.name, key: p.key }))
    teams.truncated = truncated
    return teams
  }

  /**
   * A single Jira issue → the same canonical render shape fetchProjects emits
   * per node (mirrors GitHubProvider.fetchIssueFields). Backs the dashboard's
   * lazy per-issue detail load (LIN-442) — without this, expanding an issue
   * row 404s/silently fails to load its description/comments toggle even
   * though the row itself rendered fine from fetchProjects' bulk read.
   *
   * `getIssue` passes no `fields` param, so it already receives Jira's full
   * default field set (including any custom field) — the epic-vs-subtask
   * routing in `_toCanonicalIssue` needs no extra field request here, only
   * the one-off legacy-epic-link resolution `_resolveLegacyEpicContext`
   * performs when this issue has no native `fields.parent` (LIN-2011).
   */
  async fetchIssueFields(scope, issueId) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) throw new Error(`Issue not found: ${issueId}`)
    const epicContext = await this._resolveLegacyEpicContext(client, jira)
    return this._toCanonicalIssue(jira, site, epicContext)
  }

  /**
   * An issue's native one-level subtasks (`parent = "<key>"`), the one walk behind
   * fetchIssueContext and issueDetail. Capped at JIRA_DETAIL_CHILD_CAP (the real
   * client's own default, so the cap is unchanged for fetchIssueContext); the
   * returned array carries the client's `.truncated` flag.
   */
  async _subtasks(client, jira) {
    if (!jira.key) return []
    return this._childrenSearch(client, jira.key)
  }

  /**
   * The issues whose parent is `parentKey`: a story's subtasks, or an epic's issues
   * (Jira Cloud answers `parent = <epic>` for an Epic Link child too; a live-Jira
   * claim held by finding-8c036c5e). The array carries the client's `.truncated`.
   */
  async _childrenSearch(client, parentKey) {
    return client.searchAllIssues(`parent = "${parentKey}" ORDER BY key ASC`, { fields: JIRA_ISSUE_FIELDS, cap: JIRA_DETAIL_CHILD_CAP })
  }

  /**
   * Single-issue context for the stage prompts, router, /brief, task chat and
   * recommendation: the shape `lib/providers/linear/index.js` `fetchIssueContext`
   * returns, each fact from Jira's own field (LIN-4667). Children are Jira's
   * native one-level subtasks (`parent = "<key>"`).
   *
   * - `parent` (a non-epic `fields.parent`, i.e. a subtask's story) comes from
   *   one read of the parent: real title, status and description. A failed read
   *   falls back to the nested `fields.parent` summary and status
   *   (`contextParent`). An epic parent is not a subtask parent, so `parent` is
   *   null then, matching `_toCanonicalIssue`.
   * - `project` is the epic with its description (`_contextEpic`), else the
   *   native Jira project's name.
   * - `siblings`/`cousins` with honest totals (`_contextRelated`).
   * - `issue.createdAt`/`updatedAt`/`blockedBy` as Linear's.
   *
   * Epic Link discovery (`listFields`) runs only where it can resolve
   * something: for the issue that would be the epic's child when it has no
   * native parent, never for an epic task. (LIN-2011 review finding F2 removed
   * an unconditional `_resolveEpicLinkFieldId` call here whose result could
   * resolve nothing; the lookup is now live and threads its `epicByKey`.)
   */
  async fetchIssueContext(scope, issueId) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) throw new Error(`Issue not found: ${issueId}`)
    const fields = jira.fields || {}
    const children = await this._subtasks(client, jira)
    // LIN-4667: every added read below is serial (the per-tenant burst bucket,
    // client.js) and best-effort: only the task's own read may fail the context.
    const subtaskParent = fields.parent && !isEpicParent(fields.parent) ? fields.parent : null
    const parentJira = subtaskParent ? await this._bestEffortIssue(client, subtaskParent.key || subtaskParent.id) : null
    const { project, epicKey } = await this._contextEpic(client, jira, parentJira)
    const related = await this._contextRelated(client, jira, { subtaskParent, epicKey })
    const description = adfToMarkdown(fields.description)
    return {
      issue: {
        id: jira.id,
        identifier: jira.key,
        title: fields.summary || '',
        description,
        url: site && jira.key ? `${site}/browse/${jira.key}` : null,
        state: jiraStatusToCanonical(jira),
        labels: fields.labels || [],
        blockedBy: jiraBlockedBy(fields.issuelinks),
        // The staleness line's `--since` and the Created/Updated lines (LIN-1067's Linear fields).
        createdAt: fields.created || null,
        updatedAt: fields.updated || null,
      },
      parent: subtaskParent ? contextParent(subtaskParent, parentJira) : null,
      ...related,
      project,
      children: children.map(c => this._toCanonicalIssue(c, site)),
      // Linear's named cut of the subtask read (LIN-4068), read by the task page's
      // subtask line and the records tracker: true when `_subtasks` hit its cap.
      childrenCapped: !!children.truncated,
      attachments: contextAttachments(description, fields.attachment, parentJira),
      // Pass `scope` (not the resolved client) so the nested read rebuilds its
      // own request-time client from the credential, mirroring GitHub's pattern.
      comments: await this.fetchIssueComments(scope, issueId),
    }
  }

  /**
   * A read that may fail without failing its caller (LIN-4667): any throw, or a
   * missing issue, is null. Unlike `_getIssueOrNull` (404 only), this is for the
   * context's secondary reads, which degrade to the nested fields the task's own
   * read already carries rather than lose the whole prompt.
   */
  async _bestEffortIssue(client, issueIdOrKey) {
    if (!issueIdOrKey) return null
    try {
      return (await client.getIssue(issueIdOrKey)) || null
    } catch (err) {
      console.warn(`Jira context: read of ${issueIdOrKey} failed, using what the task carries (${err?.message})`)
      return null
    }
  }

  /**
   * `{ project, epicKey }`: the context's `project` is the EPIC (LIN-2011/LIN-2007:
   * an epic is the project), `{ name, description }` like Linear's, and `epicKey`
   * names it for the sibling and cousin searches (null with no epic). Found in this order:
   *   1. the task's own `fields.parent` when it is an epic;
   *   2. for a subtask, its story's `fields.parent` when that is an epic (the
   *      story is `parentJira`, already read for the parent);
   *   3. the legacy company-managed Epic Link (`_resolveLegacyEpicContext`) on
   *      the issue that is the epic's child: the task when it has no parent,
   *      the story when the task is a subtask whose story has none.
   * No epic: the native Jira project's name with no description, as before.
   * A failed epic read keeps the nested summary as the name and leaves the
   * description off (the LIN-3378 pattern); a failed story read leaves the
   * story's epic unknown, so the native project stands. An epic task is never
   * epic-linked, so it pays for no Epic Link discovery (LIN-2011 F2's cost).
   */
  async _contextEpic(client, jira, parentJira) {
    const fields = jira.fields || {}
    const native = { project: fields.project ? { name: fields.project.name, description: null } : null, epicKey: null }
    if (issuetypeIsEpic(fields.issuetype)) return native

    const childOfEpic = fields.parent ? (isEpicParent(fields.parent) ? jira : parentJira) : jira
    if (!childOfEpic) return native

    const epicRef = childOfEpic.fields?.parent
    if (epicRef && isEpicParent(epicRef)) {
      const epicKey = epicRef.key || epicRef.id
      const epic = await this._bestEffortIssue(client, epicKey)
      if (!epic) return { project: { name: epicRef.fields?.summary || null }, epicKey }
      return { project: epicAsContextProject(epic), epicKey }
    }
    if (epicRef) return native

    try {
      const { epicLinkFieldId, epicByKey } = await this._resolveLegacyEpicContext(client, childOfEpic)
      const linkValue = epicLinkFieldId ? normalizeEpicLinkValue(childOfEpic.fields?.[epicLinkFieldId]) : null
      const epic = linkValue ? epicByKey?.get(linkValue) : null
      return epic ? { project: epicAsContextProject(epic), epicKey: epic.key || epic.id } : native
    } catch (err) {
      console.warn(`Jira context: Epic Link lookup for ${childOfEpic.key} failed, using the Jira project (${err?.message})`)
      return native
    }
  }

  /**
   * The context's related work (LIN-4667), Linear's `siblings`/`siblingsTotal`/
   * `parentChildCount`/`cousins`/`cousinsTotal` from Jira's shallower tree:
   *   - siblings: the other children of the task's container, its story when it
   *     is a subtask, else its epic; never the task. Ordered in-progress, to-do,
   *     done (Linear's `getStateOrder`), the top SIBLING_CAP kept, `siblingsTotal`
   *     the count read. `parentChildCount` is the story's child count (the task
   *     included), null with no subtask parent: an epic is the project, not a parent.
   *   - cousins: for a subtask whose story has an epic, the epic's other issues
   *     (the story's epic-mates, never the story), where Jira keeps the related
   *     work Linear finds among its siblings' children. COUSIN_CAP kept, sorted by
   *     state then identifier as Linear's are. Else none.
   * Each search reads at most JIRA_DETAIL_CHILD_CAP; one cut there sets
   * `siblingsCut`/`cousinsCut` (like Linear's `childrenCapped`), and the total is
   * then only what was read, never a guess beyond it. Serial, and best-effort: a
   * failed search leaves its list empty (total 0, not cut) and the context returns.
   */
  async _contextRelated(client, jira, { subtaskParent, epicKey }) {
    const notTask = i => i.id !== jira.id && i.key !== jira.key
    const containerKey = subtaskParent ? (subtaskParent.key || subtaskParent.id) : epicKey
    const siblingRead = containerKey ? await this._bestEffortChildren(client, containerKey) : null
    const siblings = (siblingRead?.issues || []).filter(notTask).map(jiraIssueRef).sort(byStateOrder)

    const cousinRead = subtaskParent && epicKey ? await this._bestEffortChildren(client, epicKey) : null
    const storyKey = subtaskParent?.key
    const cousins = (cousinRead?.issues || [])
      .filter(i => notTask(i) && i.key !== storyKey && i.id !== subtaskParent?.id)
      .map(jiraIssueRef)
      .sort((a, b) => byStateOrder(a, b) || (a.identifier || '').localeCompare(b.identifier || ''))

    return {
      siblings: siblings.slice(0, SIBLING_CAP),
      siblingsTotal: siblings.length,
      siblingsCut: !!siblingRead?.cut,
      parentChildCount: subtaskParent && siblingRead ? siblingRead.issues.length : null,
      cousins: cousins.slice(0, COUSIN_CAP),
      cousinsTotal: cousins.length,
      cousinsCut: !!cousinRead?.cut,
    }
  }

  /** `_childrenSearch` that never throws (LIN-4667): `{ issues, cut }`, or null when the search failed. */
  async _bestEffortChildren(client, parentKey) {
    try {
      const issues = await this._childrenSearch(client, parentKey)
      return { issues, cut: !!issues.truncated }
    } catch (err) {
      console.warn(`Jira context: children of ${parentKey} could not be read, listing none (${err?.message})`)
      return null
    }
  }

  /**
   * Recommendation/recap/brief/task-chat context (LIN-1910). Mirrors
   * `localProvider.fetchRecommendationContext` (`lib/providers/local/index.js:292`):
   * a leaf returns its context as-is; a parent gets a `focusedChild` — the
   * subtask the recommender should descend into, chosen by the shared
   * deterministic `selectFocusSubtask` picker. `signal` is accepted but not
   * threaded into the Jira HTTP client — `createJiraClient`/`client.getIssue`
   * have no abort-signal plumbing today, matching `local`'s "accept, don't
   * honor" precedent rather than leaving the option silently dropped.
   */
  async fetchRecommendationContext(scope, issueId, { noDescend = false } = {}) {
    const context = await this.fetchIssueContext(scope, issueId)

    // Leaf task, or caller wants the parent's own work: frame as a leaf with
    // no focusedChild / defer pointer.
    if (noDescend || !context.children?.length) return context

    const focusChild = parentNextOf(context.children)
    if (!focusChild) return context // all children terminal

    return { ...context, focusedChild: await this.fetchIssueContext(scope, focusChild.id) }
  }

  /**
   * An `att:` handle's Jira attachment as `{ id, title, url }`, or null when Jira has
   * no such attachment (LIN-4667; the relay's `att:` seam, interface LIN-890). `url`
   * is the attachment's content URL on the Jira site, which is not an allowed upload
   * host, so the relay answers 422 ATTACHMENT_HOST_NOT_ALLOWED and fetches nothing:
   * no guard is loosened and no Jira credential is relayed. Fetching the bytes needs
   * a credentialed relay of its own (finding-79764ec8). The real client throws
   * `status: 404` for a missing attachment, the fake returns null; both read as null.
   */
  async fetchAttachment(scope, attachmentId) {
    const client = this._clientFor(scope)
    let meta
    try {
      meta = await client.getAttachment(attachmentId)
    } catch (err) {
      if (err?.status === 404) return null
      throw err
    }
    if (!meta) return null
    const id = String(meta.id ?? attachmentId)
    const site = this._resolveSite(scope)
    const url = meta.content || (site ? `${site}/rest/api/3/attachment/content/${encodeURIComponent(id)}` : null)
    return { id, title: meta.filename || null, url }
  }

  /** Comments for an issue, oldest-first. Implementing this sets ui.comments=true. */
  async fetchIssueComments(scope, issueId) {
    const client = this._clientFor(scope)
    const comments = await client.listAllComments(issueId)
    return comments
      .map(jiraComment)
      .sort((a, b) => (new Date(a.createdAt).getTime() || 0) - (new Date(b.createdAt).getTime() || 0))
  }

  // ---------------------------------------------------------------------------
  // Agent API reads (LIN-4645): GET /api/proxy/issues/:id and /relations/:id.
  // ---------------------------------------------------------------------------
  //
  // The proxy's agent contract is Linear's wire shape (the one `flattenIssue`
  // in lib/proxy-wire.js unwraps), not `fetchIssueContext`'s curated one, so
  // these two mirror Local's `issueDetail`/`relations`. Implementing them flips
  // `ui.issueDetail`/`ui.relations` (derived from supports()), which is what
  // makes a copied Jira prompt name `/issues/{key}` and `/relations/{key}`.

  /**
   * `getIssue` that answers null for a missing issue. The real client throws
   * `status: 404` (the fake returns null), and the routes answer `404 Issue not
   * found` only on null, so without this a missing key was a mapped failure.
   */
  async _getIssueOrNull(client, issueIdOrKey) {
    try {
      return await client.getIssue(issueIdOrKey)
    } catch (err) {
      if (err?.status === 404) return null
      throw err
    }
  }

  /**
   * One issue in the proxy's detail shape, or null when it does not exist:
   * the canonical issue plus its subtask parent (with title), native subtasks,
   * every comment (the full paged walk, not the capped `fields.comment`), and
   * its issue links as `relations`/`inverseRelations` (see `jiraIssueLinks`).
   * A subtask list cut by its cap is named in a top-level `truncated`, the
   * LIN-4322 wire field; comments are walked in full, so they are never cut.
   * @returns {Promise<Object|null>}
   */
  async issueDetail(scope, issueId) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const jira = await this._getIssueOrNull(client, issueId)
    if (!jira) return null
    const fields = jira.fields || {}
    // Serial, not Promise.all: the per-tenant burst bucket (client.js).
    const epicContext = await this._resolveLegacyEpicContext(client, jira)
    const children = await this._subtasks(client, jira)
    const comments = await client.listAllComments(jira.key || jira.id)
    const base = this._toCanonicalIssue(jira, site, epicContext)
    const issue = {
      ...base,
      trashed: false,
      // An epic parent stays the canonical `project` (base.parent is null then).
      parent: base.parent
        ? { ...base.parent, title: fields.parent?.fields?.summary || null }
        : null,
      children: { nodes: children.map(c => jiraIssueRef(c)) },
      comments: {
        // The wire comment nests the author as `user: { id, name }` (Linear's shape).
        nodes: comments.map(jiraComment).map(({ id, body, createdAt, user, authorId }) => ({
          id, body, createdAt, user: { id: authorId, name: user },
        })),
      },
      ...jiraIssueLinks(fields.issuelinks),
    }
    if (children.truncated) issue.truncated = { children: true }
    return issue
  }

  /**
   * An issue's links as `{ trashed, relations: { nodes }, inverseRelations: { nodes } }`,
   * or null when it does not exist. Shares `jiraIssueLinks` with `issueDetail`,
   * so the two reads cannot disagree.
   */
  async relations(scope, issueId) {
    const client = this._clientFor(scope)
    const jira = await this._getIssueOrNull(client, issueId)
    if (!jira) return null
    return { trashed: false, ...jiraIssueLinks(jira.fields?.issuelinks) }
  }

  /**
   * Lightweight project list (no issues) — reuses `fetchProjects`'s
   * epic-derivation (`_epicsForProjects`) rather than mapping
   * `listAllProjects()` directly (LIN-2011): epics are issues, not projects,
   * so this needs its own JQL-scoped issues walk to find them.
   */
  async fetchProjectsList(scope) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const projects = await client.listAllProjects()
    const { epics } = await this._epicsForProjects(client, projects)
    return epics.map(e => this._epicToCanonicalProject(e, site))
  }

  /**
   * The project's REAL per-project workflow statuses (LIN-2018) — replaces
   * the earlier fixed synthetic 3-entry vocabulary (LIN-1886 D2(a)). `teamId`
   * is a Jira project key/id: `GET /rest/api/3/project/{key}/statuses`
   * returns one entry per ISSUE TYPE, each carrying its own `statuses[]`, so
   * this flattens across issue types and DEDUPES BY STATUS ID (never by
   * name — a project with Task/Bug/Story issue types repeats "To Do" once
   * per type). The endpoint carries no ordering, so `position` is
   * synthesized from first-appearance index across the flatten.
   *
   * No `teamId` → degrades to `[]`, not a throw: `routes/task-edit.js` and
   * `routes/task-create.js` both try/catch `states()` to `[]` and fall back
   * to a text input, and states are inherently per-project here (unlike the
   * old team-free synthetic vocabulary) — there is no team-less answer to
   * give.
   * @returns {Promise<Array<{id, name, type, position}>>}
   */
  async states(scope, teamId = null) {
    if (!teamId) return []
    const client = this._clientFor(scope)
    const issueTypes = await client.getProjectStatuses(teamId)
    const byId = new Map()
    for (const issueType of issueTypes || []) {
      for (const status of issueType?.statuses || []) {
        if (status?.id == null) continue
        const id = String(status.id)
        if (byId.has(id)) continue
        byId.set(id, {
          id,
          name: status.name || 'Unknown',
          type: jiraStatusToType(status),
          position: byId.size,
        })
      }
    }
    return [...byId.values()]
  }

  /**
   * Distinct labels on the site — Jira labels are real, global (not
   * per-project), read via `GET /rest/api/3/label`. Shape mirrors GitHub's
   * `labels()` (`{ id: name, name }`, id = name) so `resolveLabelInput`
   * (routes/proxy.js) and `issueLabels`/`updateIssueLabels` below compare like
   * with like.
   */
  async labels(scope) {
    const client = this._clientFor(scope)
    const names = await client.listAllLabels()
    return names.map(name => ({ id: name, name }))
  }

  // ---------------------------------------------------------------------------
  // Route-internal reads (LIN-1886) — the write routes call these
  // UNCONDITIONALLY before mutating. Deliberately OFF the declared
  // PROVIDER_SURFACE (route-internal data-fetch, not a capability), mirroring
  // `lib/providers/github/index.js:775-847`'s issueWriteGuard/issueDescription/
  // issueLabels/updateIssueLabels — `supports()` stays false for all four; the
  // routes gate on method EXISTENCE (`denyIfMissingRead`) instead.
  // ---------------------------------------------------------------------------

  /**
   * Trashed probe + team scope (`{ id, trashed, team, title }` or null). Jira has no
   * soft-delete, so `trashed` is always false. `title` is the issue's summary, for the
   * dispatch row (LIN-4036); it costs no extra request. `team.id` MUST be non-null: the
   * routes pass it to `resolveStateInput` to scope a symbolic `stateId`
   * (`states()` ignores it, but a null team.id 422s "the issue's team could not
   * be determined" before `states()` is ever consulted) — the issue's own
   * project key is a stable, always-present placeholder, mirroring GitHub's
   * `team: { id: repo || 'github' }`.
   * @returns {Promise<Object|null>}
   */
  async issueWriteGuard(scope, issueId) {
    const client = this._clientFor(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) return null
    const teamId = jira.fields?.project?.key || jira.fields?.project?.id || 'jira'
    // LIN-4445 Session 2 / LIN-4451 (review note 4): the Periodical gate (LIN-694) reads
    // the description and the last 20 comments from this guard, as Linear's does. The
    // description is free (already read). The comments are fetched only when the
    // description carries the gate marker, so an ordinary write makes no comment read.
    const description = adfToMarkdown(jira.fields?.description)
    const comments = await this._periodicalGateComments(client, issueId, description)
    return {
      id: jira.id,
      identifier: jira.key,
      trashed: false,
      team: { id: String(teamId) },
      title: jira.fields?.summary,
      description,
      comments: { nodes: comments },
    }
  }

  /**
   * The last 20 comments, as `{ id, body }` with Markdown bodies, for the Periodical
   * gate's evidence check. Jira's embedded `fields.comment` is oldest-first and capped,
   * so a busy ticket could drop the evidence comments; the tail comes from the full
   * comment walk instead. Empty unless the description carries the gate marker.
   */
  async _periodicalGateComments(client, issueId, description) {
    if (!extractPeriodicalGateId(description)) return []
    const all = await client.listAllComments(issueId)
    return all.slice(-20).map(c => ({ id: String(c.id), body: adfToMarkdown(c.body) }))
  }

  /**
   * The issue's description as MARKDOWN (`{ id, description, trashed }` or
   * null) — a plain string, matching every other provider's `issueDescription`
   * (`github/index.js`'s `gh.body ?? ''`, `local/index.js`, `linear/index.js`).
   *
   * The string is the CONTRACT, not an incidental convenience: `routes/proxy.js`'s
   * shared `applyDescriptionEdit` is a markdown-string read-modify-write over
   * this field (`merge(issue.description || '')` → `appendBlock`/`replace` in
   * `lib/description-edit.js`, both of which `String(...)` their input). Handed
   * the raw ADF object, that splice stringified it to `"[object Object]"`, so
   * `.../description/append` DESTROYED the stored body and
   * `.../description/replace` could never match — LIN-1886's review Blocker 1.
   *
   * Nothing needs the unconverted wire shape here: `updateIssue`'s D1 refusal
   * check reads the CURRENT stored ADF independently, off its own
   * `client.getIssue` call, and never consults this method. So the
   * append/replace lane round-trips ADF→markdown→splice→`markdownToAdf`,
   * while an issue whose stored ADF carries unrenderable content is still
   * refused (422, no write) by that same D1 guard on the way back through
   * `updateIssue`.
   * @returns {Promise<Object|null>}
   */
  async issueDescription(scope, issueId) {
    const client = this._clientFor(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) return null
    return {
      id: jira.id,
      description: adfToMarkdown(jira.fields?.description),
      trashed: false,
    }
  }

  /**
   * Current label set + trashed flag (`{ id, trashed, labels: { nodes } }` or
   * null) for the label add/remove read-modify-write. Jira labels are
   * name-keyed (like GitHub's), so each node is `{ id: name, name }`.
   * @returns {Promise<Object|null>}
   */
  async issueLabels(scope, issueId) {
    const client = this._clientFor(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) return null
    return {
      id: jira.id,
      trashed: false,
      labels: { nodes: (jira.fields?.labels || []).map(name => ({ id: name, name })) },
    }
  }

  /**
   * Write a full label set onto an issue (the write half of the label RMW).
   *
   * Diffed against the CURRENT set and emitted as ONE atomic Jira
   * `PUT /issue/{id}` with `update: { labels: [{add}, {remove}, ...] }` — Jira
   * supports this natively (unlike GitHub's per-label REST endpoints), so no
   * per-label round trip is needed. Re-reads and returns the canonical issue
   * (mirrors GitHub's `updateIssueLabels` return shape: `{ success, issue }`,
   * which `routes/proxy.js` echoes through `writeRejected` + `flattenIssue`).
   * @returns {Promise<{success: boolean, issue: Object|null}>}
   */
  async updateIssueLabels(scope, issueId, labelIds) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const jira = await client.getIssue(issueId)
    if (!jira) return { success: false, issue: null }
    const current = jira.fields?.labels || []
    const desired = (labelIds || []).map(id => String(id))
    const toAdd = desired.filter(name => !current.includes(name))
    const toRemove = current.filter(name => !desired.includes(name))
    if (toAdd.length || toRemove.length) {
      await client.updateIssue(issueId, {
        update: { labels: [...toAdd.map(name => ({ add: name })), ...toRemove.map(name => ({ remove: name }))] },
      })
    }
    const fresh = await client.getIssue(issueId)
    if (!fresh) return { success: false, issue: null }
    return { success: true, issue: this._toCanonicalIssue(fresh, site) }
  }

  // ---------------------------------------------------------------------------
  // Create contract (LIN-4451)
  // ---------------------------------------------------------------------------

  // The in-app form: title, description and the team, which here is the Jira project
  // (teamId = project key, LIN-2018). stateId and priority are not declared: a
  // transition after create is a second, non-atomic write, and priority is read
  // (LIN-4641) but never written (D3). parentId is not declared either (review note 5, disposition (b)):
  // a Jira parent is an issue key or numeric id, which the lanes refuse rather than
  // drop, so subtask filing is not advertised until that is resolved.
  createFields() {
    return ['title', 'description', 'teamId']
  }

  // The headless lanes' wider contract: projectId is the epic (the canonical project
  // level, LIN-2011), set as `parent` or as Epic Link, whichever the project's create
  // screen offers (see _epicCreateField).
  apiWriteFields() {
    return [...this.createFields(), 'projectId']
  }

  // ---------------------------------------------------------------------------
  // Writes (LIN-1886)
  // ---------------------------------------------------------------------------

  /**
   * Create an issue in a Jira project (LIN-4451): `teamId` is the project key, `title`
   * the summary, `description` the markdown to file (converted with markdownToAdf, as
   * updateIssue writes it), and `projectId` the epic (canonical project) to file it under.
   *
   * Every refusal runs BEFORE the create, so a refused create leaves nothing behind:
   * the issue type is chosen (Task preferred, else the first standard non-subtask type
   * at hierarchy level 0), the create-screen fields for it are read, the epic field is
   * chosen, and any required field this integration does not set is named (422).
   *
   * There is no cross-request cache for the create metadata. The metadata is filtered
   * by the caller's own permissions, and a per-site key cannot tell two callers
   * apart, so each create reads it fresh (creates are infrequent).
   * @returns {Promise<Object>} the created issue (canonical), re-read after the create.
   */
  async createIssue(scope, input = {}) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)
    const projectKey = input.teamId
    if (!projectKey) throw new RefResolutionError('Jira needs a project to file the issue in', { status: 422 })

    const issueType = await this._createIssueType(client, projectKey)
    const screenFields = await client.listCreateIssueTypeFields(projectKey, issueType.id)

    const fields = {
      project: { key: String(projectKey) },
      issuetype: { id: issueType.id },
      summary: input.title,
    }
    if (input.description !== undefined) fields.description = markdownToAdf(input.description)
    if (input.projectId != null && input.projectId !== '') {
      const epic = await this._epicCreateField(client, screenFields, input.projectId)
      fields[epic.fieldId] = epic.value
    }

    // Required fields the create screen wants that this integration does not set. The
    // built-ins are excluded (summary, project, issuetype, description, reporter, and
    // parent, which only an epic supplies and that case is already covered by
    // `fieldId in fields`), so only a custom field can land here.
    const BUILT_IN = new Set(['summary', 'project', 'issuetype', 'description', 'reporter', 'parent'])
    const missing = screenFields
      .filter(f => f.required && !f.hasDefaultValue && !BUILT_IN.has(f.fieldId) && !(f.fieldId in fields))
      .map(f => f.name)
    if (missing.length) {
      throw new RefResolutionError(
        `Jira needs ${missing.join(', ')} to file a ${issueType.name}, which this integration cannot set; file it in Jira instead`,
        { status: 422 },
      )
    }

    let created
    try {
      created = await client.createIssue({ fields })
    } catch (err) {
      if (err.status === 400) throw new RefResolutionError(`Jira refused the new issue: ${err.message}`, { status: 422 })
      throw err
    }

    // Jira answers the create with `{ id, key, self }`, so the canonical issue is a
    // re-read. The issue now exists, so a failed re-read is a partial write: the caller
    // must not retry the create (it would file a duplicate).
    let fresh = null
    let refreshError = null
    try {
      fresh = await client.getIssue(created.id)
    } catch (err) {
      refreshError = err
    }
    if (!fresh) {
      console.warn(`Jira createIssue: ${created.key} was created but the confirmation re-read failed: ${refreshError?.message || 'not found'}`)
      throw new PartialWriteError(
        `Jira created ${created.key} but the confirmation re-read failed — do not retry the create, read the issue instead`,
        { applied: ['created'], failed: 're-read', status: refreshError?.status, cause: refreshError },
      )
    }
    return this._toCanonicalIssue(fresh, site)
  }

  /**
   * The issue type a create uses: "Task" if the project offers it, else the first
   * standard type (not a subtask, hierarchy level 0). Subtasks are not chosen, since a
   * parent cannot be filed (see createFields). A project Jira does not know is a 422.
   */
  async _createIssueType(client, projectKey) {
    const types = await this._listCreateTypes(client, projectKey)
    const standard = types.filter(t => !t.subtask && (t.hierarchyLevel ?? 0) === 0)
    const chosen = standard.find(t => t.name === 'Task') || standard[0]
    if (!chosen) {
      throw new RefResolutionError(
        `Jira project ${projectKey} offers no standard issue type this integration can file`,
        { status: 422 },
      )
    }
    return chosen
  }

  async _listCreateTypes(client, projectKey) {
    try {
      return await client.listCreateIssueTypes(projectKey)
    } catch (err) {
      if (err.status === 404) throw new RefResolutionError(`Jira project ${projectKey} was not found`, { status: 422 })
      throw err
    }
  }

  /**
   * The epic field for a create (LIN-4451): `parent` when the create screen lists it
   * (team-managed projects), else the legacy Epic Link custom field when the screen
   * lists that (company-managed). Read from THIS project's create screen, so a field
   * that exists on the tenant but not on this screen is not chosen. Epic Link takes
   * the epic's key, so the epic is read once for it. A screen with neither is a 422.
   */
  async _epicCreateField(client, screenFields, epicId) {
    if (screenFields.some(f => f.fieldId === 'parent')) {
      return { fieldId: 'parent', value: { id: String(epicId) } }
    }
    const epicLink = screenFields.find(f => f.name === 'Epic Link')
    if (epicLink) {
      const epic = await client.getIssue(String(epicId))
      if (!epic) throw new RefResolutionError(`Epic ${epicId} was not found`, { status: 422 })
      return { fieldId: epicLink.fieldId, value: epic.key }
    }
    throw new RefResolutionError(
      "This project's create screen for this issue type offers no epic field, so the issue cannot be filed under an epic",
      { status: 422 },
    )
  }

  /**
   * Update an issue: title/description (D1-guarded), status transition
   * (D2), with `priority` silently excluded (D3) and `projectId`/top-level
   * `parentId` refused (D4). ALWAYS re-reads after any write and returns the
   * canonical mapped issue — never trusts the write response body, since a
   * 204 (title/description PUT) or the transition POST's body is not the full
   * issue shape `_toCanonicalIssue` needs (L4 finding).
   *
   * EVERY refusable check runs before the FIRST write (LIN-1886 review N1) —
   * D4's field refusals, D1's unrenderable-description guard, and the whole of
   * D2's transition resolution. A patch this method refuses therefore leaves
   * the issue untouched; a partially-applied "not updated" is not a state a
   * caller can be handed.
   * @returns {Promise<Object|null>} updated issue (canonical), or null if missing.
   */
  async updateIssue(scope, issueId, patch = {}) {
    const client = this._clientFor(scope)
    const site = this._resolveSite(scope)

    // D4 policy: refuse (422) any patch field this provider cannot genuinely
    // honor, before any read or write is attempted.
    if (patch.projectId) {
      throw new RefResolutionError(
        'Jira does not support moving an issue between projects through this integration yet',
        { status: 422 },
      )
    }
    if (patch.parentId === null) {
      throw new RefResolutionError(
        'Jira does not support promoting an issue to top-level through this integration yet',
        { status: 422 },
      )
    }

    const current = await client.getIssue(issueId)
    if (!current) return null

    // D3: patch.priority is intentionally never read here — silently excluded
    // from the Jira PUT body (mirrors ui.priority: false hiding the control).
    const fields = {}
    if (patch.title != null) fields.summary = patch.title
    if (patch.description !== undefined) {
      // D1: refuse loudly rather than silently destroy Jira-native content this
      // integration cannot round-trip losslessly.
      //
      // The message is the ENTIRE UX of this refusal, so it names the causes
      // that actually fire (LIN-1886 review F3 — it used to say only "a table,
      // attachment, panel, unsupported text formatting", written before
      // `641c7f01` widened the trigger set to mentions, emoji, smart links and
      // the structural rules, and a mention is the most common trigger of all).
      // Keep it in step with `adfHasUnrenderableContent`'s rule list; ordinary
      // Markdown-looking prose is deliberately absent because fix cycle 3
      // escapes it rather than refusing it.
      if (adfHasUnrenderableContent(current.fields?.description)) {
        throw new RefResolutionError(
          "Cannot overwrite this issue's description: it contains Jira content this integration "
          + 'cannot round-trip losslessly — an @-mention, emoji, smart link, table, attachment or '
          + 'panel; a list item holding more than one paragraph, or a nested list that starts with an '
          + 'empty item, has text after it, or sits beside another list of the same kind; a '
          + 'multi-paragraph quote, or a code block containing a blank '
          + 'line; text carrying two formatting marks at once; or a numbered list that does not '
          + 'start at 1. Edit the description in Jira instead',
          { status: 422 },
        )
      }
      fields.description = markdownToAdf(patch.description)
    }

    // D2 (LIN-2018 root fix): RESOLVE the status-transition intent completely
    // — every branch that can refuse (no matching transition, a
    // screen-required transition) runs HERE, before the first write is
    // issued. A refusal must leave the issue exactly as it was; issuing the
    // field PUT first meant a refused transition still renamed the issue
    // while telling the caller nothing was updated (LIN-1886 review N1).
    //
    // `patch.stateId` is matched EXACTLY against the issue's current real
    // status id and, on a mismatch, against each candidate transition's
    // `to.id` — never by statusCategory first-match. That was LIN-1941's
    // hazard: a `done`-category target could land on whichever done-category
    // transition happened to sort first ("Won't Do" ahead of "Done"). With
    // `states()` now exposing the project's real per-status ids (LIN-2018),
    // an exact id is always available to match against, so the ambiguity
    // cannot arise here — a `stateId` this integration cannot match against
    // the current status or any transition (a stale id, a legacy synthetic
    // alias) refuses loudly (422) rather than guessing.
    //
    // Skip-on-unchanged is unchanged in spirit: when the requested id already
    // equals the issue's current status id, no getTransitions/doTransition
    // call is made at all.
    let transitionId = null
    if (patch.stateId != null) {
      const targetStatusId = String(patch.stateId)
      const currentStatusId = current.fields?.status?.id != null ? String(current.fields.status.id) : null
      if (targetStatusId !== currentStatusId) {
        const { transitions } = await client.getTransitions(issueId)
        const match = (transitions || []).find(t => t.to?.id != null && String(t.to.id) === targetStatusId)
        if (!match) {
          throw new RefResolutionError(
            `No available Jira transition moves this issue to status '${targetStatusId}' from its current status`,
            { status: 422 },
          )
        }
        if (match.hasScreen) {
          throw new RefResolutionError(
            `Jira transition '${match.name}' requires a screen (additional required fields) this integration cannot drive`,
            { status: 422 },
          )
        }
        transitionId = match.id
      }
    }

    // --- Writes only past this point; nothing below can refuse. --------------
    // LIN-2012: Jira offers no multi-write transaction, so a failure between
    // the field PUT and the status transition (or in the confirmation
    // re-read below) can leave the issue PARTIALLY updated. `applied` names
    // what already landed, in the REQUEST's own vocabulary (title/
    // description/stateId — matching the PATCH body), so a caller can diff
    // it directly against what it sent. `applied.length === 0` is what keeps
    // a genuine total failure (nothing landed) on its unchanged plain-throw
    // path — it must never be reclassified as a partial write it isn't.
    let didWrite = false
    const applied = []
    try {
      if (Object.keys(fields).length > 0) {
        await client.updateIssue(issueId, { fields })
        if (patch.title != null) applied.push('title')
        if (patch.description !== undefined) applied.push('description')
        didWrite = true
      }
      if (transitionId != null) {
        await client.doTransition(issueId, transitionId)
        applied.push('stateId')
        didWrite = true
      }
    } catch (err) {
      if (applied.length === 0) throw err // nothing landed — ordinary total failure, unchanged behavior
      // stateId is pushed after the try's last await, so a throw here is always the transition.
      const failed = 'stateId'
      console.warn(`Jira updateIssue: partial write — ${applied.join('/')} landed, ${failed} failed (issue ${issueId}): ${err.message}`)
      throw new PartialWriteError(
        `Jira update partially applied: ${applied.join('/')} landed, ${failed} `
        + 'failed — retrying is safe (both writes are idempotent)',
        { applied: [...applied], failed, status: err.status, cause: err },
      )
    }

    let fresh
    try {
      fresh = didWrite ? await client.getIssue(issueId) : current
    } catch (err) {
      console.warn(`Jira updateIssue: partial write — ${applied.join('/')} landed, re-read failed (issue ${issueId}): ${err.message}`)
      throw new PartialWriteError(
        `Jira update landed (${applied.join('/')}) but the confirmation `
        + 're-read failed — retrying is safe',
        { applied: [...applied], failed: 're-read', status: err.status, cause: err },
      )
    }
    if (!fresh) return null
    return this._toCanonicalIssue(fresh, site)
  }

  /**
   * Create a comment from Markdown, converting to ADF on the way in. Jira's
   * comment-create response returns the full comment object (unlike the
   * sparse 204 an issue PUT returns), so this trusts the response directly
   * rather than re-reading.
   * @returns {Promise<Object>} the created comment (canonical shape, matching
   *   `fetchIssueComments`'s per-comment shape).
   */
  async createComment(scope, issueId, body) {
    const client = this._clientFor(scope)
    const adf = markdownToAdf(body)
    const created = await client.createComment(issueId, { body: adf })
    if (!created) throw new Error(`Issue not found: ${issueId}`)
    return jiraComment(created)
  }

  /** Thin single-label wrapper over `updateIssueLabels` (capability-gate completeness only — no production call site; the routes read-modify-write via `updateIssueLabels` directly). */
  async addLabel(scope, issueId, label) {
    const current = await this.issueLabels(scope, issueId)
    if (!current) return false
    const names = (current.labels?.nodes || []).map(n => n.name)
    if (names.includes(label)) return true
    const result = await this.updateIssueLabels(scope, issueId, [...names, label])
    return !!result.success
  }

  /** Thin single-label wrapper over `updateIssueLabels` (see addLabel). */
  async removeLabel(scope, issueId, label) {
    const current = await this.issueLabels(scope, issueId)
    if (!current) return false
    const names = (current.labels?.nodes || []).map(n => n.name)
    const result = await this.updateIssueLabels(scope, issueId, names.filter(n => n !== label))
    return !!result.success
  }

  // ---------------------------------------------------------------------------
  // URLs / UI capability surface
  // ---------------------------------------------------------------------------

  /**
   * Jira's "create issue" deep link (the global create dialog). Since LIN-4451
   * `createIssue` is implemented, so render.js shows the in-app form
   * (`ui.inlineCreate`) and never this link: the deep link is retired from
   * the create action. The override stays because `ui.write` derives from it,
   * and "+ Add task" is gated on `ui.write` (lib/providers/interface.js).
   * Uses the boot-configured `site` (single-tenant limitation, mirrors
   * GitHubProvider.getCreateTaskUrl's single-default-repo note).
   *
   * LIN-2011 re-review finding F4: `projectId` is `render.js`'s generic
   * `project.id` — since LIN-2011 that is the canonical (epic-derived)
   * project id, an EPIC ISSUE id, not a Jira project id. Jira allocates
   * project ids and issue ids from the same numeric entity space, so
   * threading it into `pid=` was a measured regression: at best a dead
   * link, at worst the create dialog opening against an unrelated project
   * that happens to hold that id. `render.js`'s call site
   * (`getCreateTaskUrl(urlKey, project.id)`) is shared, provider-neutral,
   * and pinned byte-identical across every provider (LIN-1973 review F2) —
   * rather than thread a second, Jira-only id through it, `projectId` is
   * ignored here and the link always opens Jira's un-scoped create dialog:
   * a real, safe affordance, not a shortcut to a wrong project.
   */
  getCreateTaskUrl(_urlKey, _projectId) {
    if (!this.site) return 'https://www.atlassian.com/software/jira'
    const base = String(this.site).replace(/\/+$/, '')
    return `${base}/secure/CreateIssue!default.jspa`
  }

  /**
   * `write`/`comments`/`inlineCreate`/`inlineEdit` all auto-derive from the base
   * getter (getCreateTaskUrl override + fetchIssueComments/createComment
   * implemented + createIssue implemented (LIN-4451) → inlineCreate true,
   * updateIssue implemented (LIN-1886) → inlineEdit true).
   * Override only the abstract flags Jira's own schema decides: subtasks (native
   * one-level parent/child, best-effort mapped), estimates (no story-point field
   * this phase — LIN-1888), priority (LIN-1886 D3: priority is read
   * onto Harbour's scale since LIN-4641 but never written back to Jira, so the
   * in-app edit form hides the control rather than offer an edit that would be
   * dropped), plus displayName (LIN-1885 research: `server.js`'s
   * bound-binding row reads `ui.displayName` — without this override a bound
   * Jira workspace would render lowercase `jira`. Settings' add-row displayName
   * used to be a SEPARATE static source (`KNOWN_ADD_PROVIDERS`'s own `displayName`
   * field) that could drift from this one; LIN-2010 deleted that list, so the
   * add-row now reads this same `ui.displayName` too — the divergence this
   * comment used to warn about no longer exists).
   */
  get ui() {
    return { ...super.ui, estimates: false, subtasks: true, priority: false, displayName: 'Jira' }
  }

  // ---------------------------------------------------------------------------
  // Identity (LIN-2010)
  // ---------------------------------------------------------------------------

  get landingCatalogue() {
    // LIN-3980: confirmed from source, not a placeholder. Jira Cloud sites,
    // reached by an API token (routes/jira-auth.js GET /auth/jira, the link
    // form) or by OAuth 3LO (/auth/jira/oauth); lib/providers/jira/client.js
    // speaks Jira Cloud REST v3. Resolves LIN-2169.
    return { blurb: 'your Jira Cloud sites, by API token or OAuth', order: 3 }
  }

  /**
   * No row-level `configPredicate` — the row stays unconditional (Basic auth
   * needs no server config). The gate lives on the OAuth *shape* via its
   * existing `requiresConfig: 'jiraOAuth'`, an independent mechanism from the
   * row-level gate `github` uses (F1).
   *
   * `createsWorkspace: false` is written explicitly (self-documenting, even
   * though falsy is already the read site's default): the add binds onto the
   * workspace you are in.
   */
  get addProvider() {
    return {
      blockedBy: null,
      createsWorkspace: false,
      authShapes: [
        { value: 'basic', label: 'API token' },
        { value: 'oauth', label: 'OAuth', requiresConfig: 'jiraOAuth' },
      ],
    }
  }

  /**
   * `makes` says what `/auth/jira/oauth?mode=new` does today (LIN-4705): a new workspace for a Jira Cloud site, except
   * that a signed-in person who already has a Jira workspace is taken back to it (`routes/jira-auth.js`, the
   * `if (existing)` branch) until LIN-2819 makes the route mint a fresh one. Witnessed by
   * `tests/unit/lin-1890-jira-entry-layer.test.js` (its LIN-4705 case): if that branch changes, the test fails and this line changes with it.
   */
  get entryCta() {
    return {
      href: '/auth/jira/oauth?mode=new',
      isConfigured: isJiraOAuthConfigured,
      makes: 'A new workspace for a Jira Cloud site. If you already have a Jira workspace, this opens that one instead.',
    }
  }

  /**
   * LIN-2010 Phase 2: Jira has no App-installation layer — an OAuth grant's
   * accessible-resources call yields sites directly (see `fetchJiraAccessibleResources`),
   * so the connection unit and the scope unit are the same granularity: a site.
   */
  get connectionUnit() {
    return 'site'
  }

  /** LIN-2010 Phase 2: a scope is one Atlassian site. */
  get scopeType() {
    return 'site'
  }

  /**
   * LIN-2010 Phase 2 — thin delegation to {@link fetchJiraAccessibleResources},
   * verbatim output, so `supports('listScopes')` and the generic
   * ProviderInterface surface work for Jira without a call-site change.
   * @param {string} accessToken - the OAuth access token from completeAuth.
   * @returns {Promise<Array<{cloudId: string, url: string, name: string}>>}
   */
  async listScopes(accessToken) {
    return fetchJiraAccessibleResources(accessToken)
  }

  // ---------------------------------------------------------------------------
  // Auth — the Jira consumer of the LIN-562 binding seam (LIN-1885 beat 2)
  // ---------------------------------------------------------------------------

  /**
   * Validate a Basic-auth credential via a lightweight read probe (LIN-1885):
   * `GET /rest/api/3/myself`. Mirrors the settings refresh route's READ_PROBES
   * pattern (`server.js` ~2770-2787) in spirit, but Jira's Phase 1 read surface
   * has no `fetchViewer`/`fetchOrganization`/`fetchProjectsList` to reuse
   * through that generic list, so the probe is a direct client call instead.
   * Used by `routes/jira-auth.js`'s link handler to validate-then-link
   * synchronously — a failed probe throws (the client's status-carrying
   * error), never silently linking a dead credential.
   * @param {{email: string, apiToken: string, site: string}} credential
   * @returns {Promise<{accountId: string, emailAddress?: string, displayName?: string}>}
   */
  async validateCredential(credential) {
    // LIN-1887: takes either credential shape verbatim — Basic
    // `{email, apiToken, site}` or OAuth `{authType:'oauth', accessToken, cloudId, site}`
    // — because `createJiraClient` already forks on `authType` and this is a
    // pass-through. `GET /rest/api/3/myself` is deliberately the identity probe
    // for BOTH shapes (rather than `api.atlassian.com/me` for OAuth): it needs no
    // scope beyond `read:jira-user`, so it does not widen the D2 consent set, and
    // it returns the same Atlassian `accountId`, so a human upgrading a Basic
    // link to OAuth resolves to the same Harbour account instead of colliding
    // with themselves.
    const client = this._clientForCredential(credential)
    return client.getMyself()
  }

  /**
   * The signed-in person on the agent API's shape (`{ id, name, email }`, LIN-2350's `viewer`), from the same
   * `GET /rest/api/3/myself` the credential probe reads (LIN-4657). Implementing it turns on `supports('viewer')`, so
   * `/api/proxy/me` answers for Jira. Its scope is the workspace credential's, so it names the credential holder: the
   * `?assignee=me` filter never asks it on Jira (LIN-4644). Me there is the displayName stored from this same endpoint
   * at sign-in, the name `_toCanonicalIssue` puts on `assignee` (server.js `resolveAssigneeSelection`).
   * @param {object} scope - the per-call credential (`_clientFor`)
   * @returns {Promise<{id: string, name: string|null, email: string|null}>}
   */
  async viewer(scope) {
    const me = await this._clientFor(scope).getMyself()
    return { id: me.accountId, name: me.displayName || null, email: me.emailAddress || null }
  }
}

/** Singleton Jira provider (client/site injected at boot via configure()). */
export const jiraProvider = new JiraProvider()

// Module-load self-registration (see registry.js header for the lifecycle
// rationale). Importing this module is what populates the registry under
// 'jira'; server.js's side-effect import (LIN-1885 beat 4) is what makes that
// import actually happen at boot.
registerProvider(jiraProvider)
