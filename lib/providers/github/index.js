// =============================================================================
// GitHub Issues Provider (LIN-178) — the abstraction's first FOREIGN backend
// =============================================================================
//
// Where the Local provider (LIN-356) was a self-designed backend built to fit
// the canonical model, GitHub Issues is a genuinely hostile third-party schema:
//   * no subtasks        — issues have no parent/child hierarchy
//   * no estimates        — there is no story-point field
//   * repos, not teams    — work is partitioned by repository, not by "team"
//   * binary state        — an issue is only `open` / `closed`, never a
//                           multi-step workflow
// Surviving that schema unchanged is the whole point of this ticket: it proves
// the canonical state model + provider contract are real abstractions, not a
// Linear shape wearing a trench coat.
//
// Scope (LIN-178, per the finalized scope comments): GitHub **Issues only**.
// GitHub Projects (column→state mapping) is a separate provider/ticket, and the
// OAuth login flow, login-page provider selection, and workspace-switcher icons
// are LIN-541. This module is the provider mapping + capability declaration only.
//
// --- Token / repo / auth split (mirrors LocalProvider's token semantics) ------
// The landed read seam (LIN-356 / PR #382) calls every provider as
// `provider.fetchX(getWorkspaceToken(workspace), …)`. The Local provider treats
// that token as its STORE PARTITION KEY. The GitHub provider treats the per-call
// first argument as the **call scope** — which repo to read/write AND, on the
// GitHub App path, the credential that authenticates the call.
//
// Two scope shapes are accepted (see `_clientFor`):
//   * a bare `owner/name` repo STRING → authenticate via the boot `client`
//     (configure({ client })). The legacy single-account path: one configured
//     client serves every repo on that account; the per-call string picks the
//     repo. Used by the unit tests and any deploy that injects a client at boot.
//   * a `{ repo, token }` BINDING CREDENTIAL → build a REQUEST-TIME client from
//     the installation `token` (createGitHubClient) and read `repo` per call.
//     This is the GitHub App credential path (LIN-713): production NEVER
//     configures a boot client (server.js wires only the local provider; the
//     boot `client` is configured only in routes/test.js), so the stored
//     installation token is what mints a working request-time auth header. The
//     repo slug is still the per-call argument — never hoisted to boot config.
// One configured client (one account / PAT) therefore serves the boot path; the
// binding credential carries its own installation token on the App path.
//
// --- Capability profile (LIN-178) --------------------------------------------
//   write:     true  → overrides getCreateTaskUrl (what ui.write derives from) +
//                      implements createIssue/updateIssue/createComment
//   comments:  true  → implements fetchIssueComments
//   labels:    true  → implements addLabel/removeLabel/labels
//   subtasks:  false → ui getter (GitHub issues have no hierarchy)
//   estimates: false → ui getter (no estimate field)
//   teams:     false → fetchTeams returns [] (repos are the team analog, but the
//                      canonical `teams` surface stays empty — not a throw, so the
//                      dashboard's fetchAndPrepareProjects works unchanged)
// Relations are NOT implemented: GitHub has sub-issues, issue dependencies and
// close-as-duplicate, but whether the App's installation token may call them is
// unverified (LIN-3092's gap list), so relations/createRelation/deleteRelation
// stay the base NotImplementedError decline (supports() === false).
//
// Agent API reads (LIN-3092): `viewer`, `projects`, `issues` and `issueDetail`
// are implemented, so `GET /api/proxy/me`, `/projects`, `/issues` and
// `/issues/{id}` answer on a GitHub workspace as on any other, and
// `ui.issueDetail` (derived from supports()) turns on the prompt hints. `issues`
// takes a `state` filter (open | closed | all, `issueListStates`) so closed
// issues, the record of finished work, can be read. `createLabel` backs
// `POST /api/proxy/labels`. Still declined, with reasons on LIN-3092: relations
// (parent/child, blocks, duplicate: the App's access is unverified), comment
// edit/delete, cycles, uploads.

import { ProviderInterface, ProviderInputError, ProviderConfigError, LabelExistsError } from '../interface.js'
import { registerProvider } from '../registry.js'
import { SOURCE_GITHUB } from '../models.js'
// The one "this reference cannot be resolved" error class both write surfaces
// (routes/proxy.js `refResolutionFailed`, routes/workspace-api.js
// `issueRefResolutionFailed`) already map to a clean 422 (LIN-1559 — see
// `githubStateIdToCanonicalType`). A leaf module (it imports only workspace.js +
// models.js), so this adds no cycle.
import { RefResolutionError } from '../../proxy-ref-resolver.js'
import { createGitHubClient, GITHUB_PER_PAGE_MAX } from './client.js'
import { mintInstallationToken, buildAuthorizeUrl, buildInstallUrl, exchangeOAuthCode, completeAppInstallation, isGitHubConfigured } from './app-auth.js'

export { createGitHubClient } from './client.js'

// The GitHub App auth URLs (authorize / token / installation) live in the shared
// app-auth seam now (LIN-735) — beginAuth/beginInstall/completeAuth delegate there
// so the Issues and Projects providers build identical URLs.

// -----------------------------------------------------------------------------
// Pure state mapping — GitHub open/closed (+ state_reason) → canonical state.
// -----------------------------------------------------------------------------
//
// GitHub issue state is binary (`open` / `closed`) with an optional
// `state_reason` on closed issues (`completed` | `not_planned` | `reopened`).
// The canonical model has no "in progress" signal GitHub can supply, so an open
// issue maps to `unstarted` (the neutral "to do" — ○), never `started`: claiming
// every open issue is in-progress would be a lie the schema does not support.
//   open                         → unstarted  (To Do)
//   closed, reason not_planned   → canceled   (treated like Linear's canceled)
//   closed (completed / default) → completed  (Done)
// Exported so the mapping is unit-testable in isolation (mirrors state-map.js).
export function githubStateToCanonical(issue = {}) {
  if (issue.state === 'closed') {
    if (issue.state_reason === 'not_planned') {
      return { name: 'Closed (not planned)', type: 'canceled' }
    }
    return { name: 'Closed', type: 'completed' }
  }
  return { name: 'Open', type: 'unstarted' }
}

/**
 * Canonical workflow states the GitHub provider exposes (states() read).
 * GitHub has no native workflow — these are the two real states an issue can be
 * in, each mapping 1:1 onto a canonical state.type.
 */
const GITHUB_STATES = [
  { id: 'open', name: 'Open', type: 'unstarted', position: 0 },
  { id: 'closed', name: 'Closed', type: 'completed', position: 1 },
]

/**
 * Resolve one of THIS provider's own state ids (`open` / `closed`, as emitted by
 * `states()`) back to a canonical `state.type` (LIN-1559).
 *
 * Why this exists: both PATCH surfaces resolve a symbolic state ref against
 * `states()` and then hand the provider `input.stateId` — the provider's own id,
 * NOT a canonical `state` object. `updateIssue` only ever read `patch.state.type`,
 * so every `stateId` write was silently dropped: a 200 whose issue never moved.
 * An unknown id (e.g. a UUID that the routes' UUID fast-path waved through
 * without consulting `states()`) is a caller error, so it raises the same
 * `RefResolutionError` an unmatched symbolic name would — a loud 422 naming the
 * accepted vocabulary, never a dropped patch and never a 500.
 *
 * @param {string} stateId
 * @returns {string} the canonical state.type
 * @throws {RefResolutionError} 422 when the id is not one this provider emits
 */
export function githubStateIdToCanonicalType(stateId) {
  const match = GITHUB_STATES.find(s => s.id === String(stateId))
  if (match) return match.type
  throw new RefResolutionError(
    `Cannot resolve state '${stateId}' — GitHub issues are only ${GITHUB_STATES.map(s => s.id).join(' or ')}`,
    { status: 422, candidates: GITHUB_STATES.map(s => s.id) },
  )
}

/**
 * Strip GitHub's own `#`-prefixed identifier rendering (LIN-2361) at the point it enters this
 * provider's issueId-taking methods. `ISSUE_ID_REGEX` (lib/workspace.js) now accepts a leading
 * `#` so every Harbour surface can render/echo `#55` as-is (a worker copying what it's shown must
 * have that string accepted end to end) — but a literal `#` reaching client.js's REST URL
 * interpolation (`/repos/{repo}/issues/{number}`) is a fragment delimiter, silently truncating to
 * a DIFFERENT valid endpoint (issue list on GET, issue create on POST), not a 404. So the widened
 * validator and this strip must ship together: widening alone is a silent-wrong-endpoint hazard,
 * not a visible failure.
 */
function stripHashPrefix(issueId) {
  return typeof issueId === 'string' && issueId.startsWith('#') ? issueId.slice(1) : issueId
}

/** The `state` values the agent API's issue list takes (LIN-3092). `open` is the default. */
export const GITHUB_ISSUE_LIST_STATES = Object.freeze(['open', 'closed', 'all'])

// The issue list's page size is capped at GitHub's own per-page maximum
// (GITHUB_PER_PAGE_MAX, owned by the client), whatever `limit` the route allows
// (its maximum is 250).

/**
 * The issue list's page cursor (LIN-3092): opaque to callers, `<page>:<perPage>`
 * inside. The page size travels in the cursor so a caller who changes `limit`
 * mid-walk cannot shift the pages and skip or repeat issues.
 * @throws {ProviderInputError} for anything this provider did not mint
 */
function parseIssueCursor(after) {
  const m = /^(\d{1,6}):(\d{1,3})$/.exec(String(after))
  const page = m ? Number(m[1]) : 0
  const perPage = m ? Number(m[2]) : 0
  if (page < 1 || perPage < 1 || perPage > GITHUB_PER_PAGE_MAX) {
    throw new ProviderInputError('Invalid page cursor: pass back the previous response\'s pageInfo.endCursor unchanged, or start again without one')
  }
  return { page, perPage }
}

/**
 * GitHub REST comment → the provider's comment shape, the one mapper behind
 * fetchIssueComments, createComment and issueDetail (LIN-3092), so the reads
 * cannot disagree. `user` is the login; `authorId` the GitHub user id (LIN-4535).
 */
function githubComment(c) {
  return {
    id: String(c.id),
    body: c.body,
    createdAt: c.created_at,
    user: c.user?.login || 'github',
    authorId: c.user?.id != null ? String(c.user.id) : null,
  }
}

/** Split an `owner/name` repo slug into its parts. */
function parseRepo(repo) {
  const [owner, name] = String(repo || '').split('/')
  return { owner: owner || '', name: name || '' }
}

export class GitHubProvider extends ProviderInterface {
  /**
   * @param {{ client?: object, repo?: string, clientFactory?: (token: string) => object, fetchImpl?: Function }} [opts]
   *   client        — the GitHub REST boundary (see client.js / fake-client.js).
   *   repo          — default `owner/name` used ONLY by getCreateTaskUrl (the "+
   *                   Add task" deep link); reads/writes take the repo per call.
   *   clientFactory — test/DI seam (LIN-713): builds the PER-REQUEST client from a
   *                   token. Production leaves it unset, so `_clientForToken`
   *                   mints a real createGitHubClient; tests inject the fake so the
   *                   request-time path runs offline.
   *   fetchImpl     — test/DI seam (LIN-3125 Phase 0): the network seam threaded
   *                   into completeAppInstallation / exchangeOAuthCode. Production
   *                   leaves it unset ⇒ global fetch ⇒ byte-identical behaviour.
   */
  constructor({ client, repo, clientFactory, fetchImpl } = {}) {
    super()
    this.name = 'github'
    this.client = client || null
    this.repo = repo || null
    this.clientFactory = clientFactory || null
    this.fetchImpl = fetchImpl || null
  }

  /**
   * Inject the client (and optional default repo / per-request client factory) at
   * server boot, keeping registration import-driven while allowing dependency
   * injection of the HTTP boundary — exactly LocalProvider.configure({ store }).
   * @returns {this}
   */
  configure({ client, repo, clientFactory, fetchImpl } = {}) {
    if (client) this.client = client
    if (repo) this.repo = repo
    if (clientFactory) this.clientFactory = clientFactory
    if (fetchImpl) this.fetchImpl = fetchImpl
    return this
  }

  _requireClient() {
    if (!this.client) {
      throw new Error('GitHubProvider: client not configured (call configure({ client }) at boot)')
    }
    return this.client
  }

  /**
   * Resolve the REST client + repo slug for a single read/write call (LIN-713).
   *
   * The per-call `scope` is either:
   *   - a bare `owner/name` STRING → authenticate via the boot `client`
   *     (`_requireClient`). Legacy single-account path; unchanged behaviour for
   *     the unit tests and any boot-configured deploy.
   *   - a `{ repo, token }` BINDING CREDENTIAL → build a REQUEST-TIME client from
   *     the installation `token` (`_clientForToken` → createGitHubClient) and take
   *     the repo from `repo`. The GitHub App path: production never configures a
   *     boot client, so the stored installation token authorizes the request.
   *
   * Either way the repo slug is the per-call argument. A credential missing its
   * installation token is a hard error (no silent fall-through to a boot client
   * that production does not have).
   * @param {string | {repo?: string, token?: string}} scope
   * @returns {{ client: object, repo: string|null }}
   */
  _clientFor(scope) {
    if (scope && typeof scope === 'object') {
      // LIN-1887 F3.3: the ambiguous-binding refusal must fail LOUDLY here.
      // Without this check the marker carries no `token`, so it would land on
      // the throw below with a misleading "missing installation token" message —
      // and, worse, a scope that merely dropped its `repo` would be swallowed
      // silently by the `repo ?? null` default and turn a wrong-repo call into a
      // scope-less one. That is why the github half needed its own explicit
      // failure rather than inheriting Jira's, whose `!apiToken || !site` throw
      // already fails closed.
      if (scope.ambiguousCallScope) {
        throw new Error('GitHubProvider: this workspace has several GitHub bindings and the active one could not be identified — refusing to guess which repo to call')
      }
      const { token, repo } = scope
      if (!token) {
        throw new Error('GitHubProvider: binding credential is missing an installation token (cannot build a request-time client)')
      }
      return { client: this._clientForToken(token), repo: repo ?? null }
    }
    return { client: this._requireClient(), repo: scope }
  }

  /**
   * `getIssue` that answers null for a missing issue (LIN-3092, the LIN-4645
   * lesson). The real client THROWS `status: 404` where the fake returns null,
   * and the routes answer `404 Issue not found` only on null, so every read of
   * one issue goes through here. An id that is not a number is no GitHub issue,
   * so it is null without a request (and never reaches a URL).
   * @returns {Promise<Object|null>} the raw GitHub issue (which may be a pull request)
   */
  async _getIssueOrNull(client, repo, issueId) {
    if (!/^\d+$/.test(String(issueId))) return null
    try {
      return await client.getIssue(repo, issueId)
    } catch (err) {
      if (err?.status === 404) return null
      throw err
    }
  }

  // ---------------------------------------------------------------------------
  // Shape mapping: GitHub REST issue → canonical issue (mirrors LocalProvider).
  // ---------------------------------------------------------------------------
  _toCanonicalIssue(gh) {
    const milestone = gh.milestone || null
    return {
      source: SOURCE_GITHUB, // provenance stamp (LIN-561)
      id: String(gh.number),
      identifier: `#${gh.number}`,
      title: gh.title,
      description: gh.body ?? '',
      estimate: null, // GitHub has no estimates (capability: estimates:false)
      priority: 0,
      sortOrder: gh.number,
      createdAt: gh.created_at,
      dueDate: milestone?.due_on ?? null,
      completedAt: gh.closed_at ?? null,
      url: gh.html_url ?? null,
      parent: null, // GitHub issues have no hierarchy (capability: subtasks:false)
      project: milestone
        ? { id: String(milestone.number), name: milestone.title }
        : null,
      state: githubStateToCanonical(gh),
      assignee: gh.assignee ? { name: gh.assignee.login } : null,
      labels: { nodes: (gh.labels || []).map(l => ({ name: typeof l === 'string' ? l : l.name })) },
      // Not read from GitHub (sub-issues/dependencies are unread, createRelation
      // is declined: LIN-3092's gap list) — always empty. The dependency views
      // read this shape and find no edges.
      relations: { nodes: [] },
    }
  }

  /** GitHub milestone → canonical project. */
  _toCanonicalProject(milestone) {
    return {
      id: String(milestone.number),
      name: milestone.title,
      content: milestone.description ?? null,
      url: milestone.html_url ?? null,
      sortOrder: milestone.number ?? 0,
    }
  }

  /**
   * The repo binding itself → a canonical project/container (LIN-718).
   *
   * GitHub milestones are optional, so a repo can have zero milestones AND zero
   * issues — and milestones-only `projects` then yields no container at all, so
   * an installed repo renders nothing in the tree (no fallback fires either: the
   * synthetic 'No Project' group is added only when a milestone-less issue
   * exists). Linear/Local both list projects independently of issues, so their
   * empty projects surface for free; emitting a per-repo container here makes
   * GitHub behave the same — an installed repo always has at least one container.
   *
   * Its `id` is the `owner/name` slug (milestone ids are numeric, NO_PROJECT is
   * `__no_project__`, so this never collides with either), and `sortOrder: 0`
   * sorts it above the repo's milestones. No issue references the slug as its
   * `project.id`, so the container's forest roots are empty — exactly the
   * empty-state the renderer already draws for an empty Linear/Local project.
   */
  _toRepoContainerProject(repo) {
    const { owner, name } = parseRepo(repo)
    const slug = owner && name ? `${owner}/${name}` : String(repo || 'github')
    return {
      id: slug,
      name: slug,
      content: null,
      url: owner && name ? `https://github.com/${owner}/${name}` : null,
      sortOrder: 0,
    }
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Projects + issues for the dashboard. `repo` is the `owner/name` slug.
   * Milestones become canonical projects; issues without a milestone have
   * `project: null` (the dashboard groups them in the cross-project sections).
   * @returns {Promise<{organizationName, projects, issues}>}
   */
  async fetchProjects(scope, _teamId = null, _opts = {}) {
    const { client, repo } = this._clientFor(scope)
    const [issues, milestones] = await Promise.all([
      client.listIssues(repo),
      client.listMilestones(repo),
    ])
    const { owner } = parseRepo(repo)
    return {
      organizationName: owner || 'GitHub',
      // The repo binding is always emitted as a container (LIN-718), so an
      // installed repo with zero milestones/issues still renders an empty
      // GitHub Issues container. Milestones follow as their own projects.
      projects: [this._toRepoContainerProject(repo), ...milestones.map(m => this._toCanonicalProject(m))],
      issues: issues.map(gh => this._toCanonicalIssue(gh)),
    }
  }

  /**
   * Lightweight project list (milestones only, no issues). Walks every page of
   * every milestone (LIN-3092): a projectId the agent API's /projects listed
   * resolves through here on POST/PATCH /issues, so a repo past 100 milestones
   * must not lose the later ones.
   */
  async fetchProjectsList(scope) {
    const { client, repo } = this._clientFor(scope)
    const milestones = await client.listAllMilestones(repo)
    return milestones.map(m => this._toCanonicalProject(m))
  }

  /**
   * Repos are GitHub's team analog, but the canonical `teams` surface stays
   * EMPTY (capability teams:false). Returning [] rather than throwing keeps the
   * dashboard's fetchAndPrepareProjects provider-agnostic — same A⇄D contract
   * the Local provider documents.
   */
  async fetchTeams(_scope) {
    return []
  }

  // LIN-1972: no teamId (no teams). `projectId` means milestone id only —
  // stateId/priority are deliberately NOT declared: createIssue above already
  // silently drops both, and narrowing the contract to match is the interim
  // guard LIN-1557 asks for.
  createFields() {
    return ['title', 'description', 'projectId']
  }

  /** A single GitHub issue → the same canonical render shape fetchProjects emits. */
  async fetchIssueFields(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh) throw new Error(`Issue not found: ${issueId}`)
    return this._toCanonicalIssue(gh)
  }

  /**
   * Single-issue context for the detail/recommendation surfaces. GitHub issues
   * are flat, so there is no parent and no children; siblings/cousins are empty.
   * Mirrors the Local provider's fetchIssueContext shape.
   */
  async fetchIssueContext(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh) throw new Error(`Issue not found: ${issueId}`)
    const milestone = gh.milestone || null
    return {
      issue: {
        id: String(gh.number),
        identifier: `#${gh.number}`,
        title: gh.title,
        description: gh.body ?? '',
        url: gh.html_url ?? null,
        state: githubStateToCanonical(gh),
        // Flat name array, matching the Linear/Local fetchIssueContext contract
        // the prompt (formatLabels) + AI-recommend consumers read (LIN-406).
        labels: (gh.labels || []).map(l => (typeof l === 'string' ? l : l.name)),
      },
      parent: null,
      siblings: [],
      siblingsTotal: 0,
      parentChildCount: null,
      cousins: [],
      cousinsTotal: 0,
      project: milestone ? { name: milestone.title, description: milestone.description ?? null } : null,
      children: [],
      // Pass `scope` (not the resolved `repo`) so the nested read rebuilds the
      // same per-request client from the binding credential on the App path.
      comments: await this.fetchIssueComments(scope, issueId),
    }
  }

  /**
   * Recommendation/recap/brief context. GitHub issues never have children, so
   * this is always the leaf case: return the context as-is with no focusedChild,
   * regardless of noDescend. (Mirrors the Local provider's leaf branch.)
   */
  async fetchRecommendationContext(scope, issueId, _opts = {}) {
    return this.fetchIssueContext(scope, issueId)
  }

  /**
   * Comments for an issue, oldest-first. Implementing this sets ui.comments=true.
   * Every comment, by the client's bounded walk (LIN-3092: it stopped at 100);
   * a walk cut by its bound keeps `.truncated` on the returned array.
   * `authorId` is the author's GitHub user id, the key the comment-ingest reader
   * matches (LIN-4535, lib/comment-ingest.js).
   */
  async fetchIssueComments(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const comments = await client.listComments(repo, issueId)
    const out = (comments || [])
      .map(githubComment)
      .sort((a, b) => (new Date(a.createdAt).getTime() || 0) - (new Date(b.createdAt).getTime() || 0))
    if (comments?.truncated) out.truncated = true
    return out
  }

  /** Substring/qualifier search over the repo's issues. */
  async search(scope, query) {
    const { client, repo } = this._clientFor(scope)
    const issues = await client.searchIssues(repo, query)
    return issues.map(gh => this._toCanonicalIssue(gh))
  }

  /** The two canonical workflow states a GitHub issue can occupy. */
  async states(_repo, _teamId = null) {
    return GITHUB_STATES.map(s => ({ ...s }))
  }

  /** Distinct labels defined on the repo: every page (LIN-3092), so `resolveLabelInput` finds a label past the 100th. */
  async labels(scope) {
    const { client, repo } = this._clientFor(scope)
    const labels = await client.listLabels(repo)
    return labels.map(l => ({ id: l.name, name: l.name, color: l.color ?? null }))
  }

  // ---------------------------------------------------------------------------
  // Agent API reads (LIN-3092) — the `apiReads` surface the proxy's
  // GET /me, /projects, /issues and /issues/{id} gate on. Each answers in the
  // proxy's wire shape (Linear's nested `{ nodes }`, which `flattenIssue`
  // unwraps), as Local's and Jira's do.
  // ---------------------------------------------------------------------------

  /**
   * Who the agent API's credential acts as (`{ id, name, email }`).
   *
   * A workspace's binding credential is a GitHub App INSTALLATION token, which
   * cannot read `/user` (lib/github-install-flow.js). What it writes is
   * authored by the App's bot account, `<GITHUB_APP_SLUG>[bot]`, so that is the
   * identity reported, read by its public login (`GET /users/{login}`). Its `id`
   * is the GitHub user id a comment carries as `user.id`, so an agent can tell
   * its own comments. A bare repo string (the boot client, a PAT) reads `/user`.
   * `name` is the login either way, the same name comments carry.
   * @throws {ProviderConfigError} when GITHUB_APP_SLUG is unset on the App path
   */
  async viewer(scope) {
    const { client } = this._clientFor(scope)
    if (scope && typeof scope === 'object') {
      const slug = process.env.GITHUB_APP_SLUG
      if (!slug) {
        throw new ProviderConfigError('GITHUB_APP_SLUG is not configured on this server, so the GitHub App identity behind this workspace cannot be read')
      }
      const bot = await client.getUser(`${slug}[bot]`)
      return { id: String(bot.id), name: bot.login, email: null }
    }
    const user = await client.getAuthenticatedUser()
    return { id: String(user.id), name: user.login, email: null }
  }

  /**
   * `viewer()` answers for the App, not for whoever is signed in, so the
   * dashboard's assignee filter must not offer it as "Me" (server.js
   * `canFilterByMeFor` / `resolveAssigneeSelection`, LIN-3092).
   */
  get viewerIsSignedInPerson() {
    return false
  }

  /**
   * The repo's OPEN milestones as the agent API's projects (`{ id, name, content, url }`).
   * `id` is the milestone number, the id `createIssue`'s `projectId` takes. The
   * board's repo container (`_toRepoContainerProject`) is a render construct, not
   * a project an issue can be filed in, so it is not listed.
   */
  async projects(scope) {
    const { client, repo } = this._clientFor(scope)
    const milestones = await client.listOpenMilestones(repo)
    return milestones.map(m => ({
      id: String(m.number),
      name: m.title,
      content: m.description ?? null,
      url: m.html_url ?? null,
    }))
  }

  /** The `state` values `issues()` takes: the proxy route validates `?state=` against this. */
  get issueListStates() {
    return GITHUB_ISSUE_LIST_STATES
  }

  /**
   * One page of the repo's issues (`{ nodes, pageInfo }`), pull requests left out.
   *
   * `hasNextPage` is decided from the RAW page length: GitHub's list includes
   * pull requests, so a full page can hold fewer issues, or none, and judging the
   * end by the filtered count would stop the walk early. A full page of PRs is
   * therefore an empty page with `hasNextPage: true`, which is the truth. The
   * page size is `first` capped at GitHub's 100, and travels in the cursor.
   * @throws {ProviderInputError} for a team filter (GitHub has no teams), an
   *   unknown `state`, or a cursor this provider did not mint
   */
  async issues(scope, { teamId = null, first = 50, after = null, state = null } = {}) {
    if (teamId) throw new ProviderInputError('GitHub Issues workspaces have no teams: omit teamId')
    const listState = state ?? 'open'
    if (!GITHUB_ISSUE_LIST_STATES.includes(listState)) {
      throw new ProviderInputError(`state must be one of ${GITHUB_ISSUE_LIST_STATES.join(', ')}`)
    }
    const { client, repo } = this._clientFor(scope)
    const { page, perPage } = after != null
      ? parseIssueCursor(after)
      : { page: 1, perPage: Math.min(Math.max(Number(first) || 1, 1), GITHUB_PER_PAGE_MAX) }
    const raw = await client.listIssuesPage(repo, { state: listState, page, perPage })
    const hasNextPage = raw.length >= perPage
    return {
      nodes: raw.filter(gh => !gh.pull_request).map(gh => this._toCanonicalIssue(gh)),
      pageInfo: { hasNextPage, endCursor: hasNextPage ? `${page + 1}:${perPage}` : null },
    }
  }

  /**
   * One issue in the proxy's detail shape, or null when there is no such issue:
   * the canonical issue, open or closed, plus every comment oldest-first (the
   * bounded walk; a cut one is named in the top-level `truncated`, the LIN-4322
   * wire field). Each comment nests its author as `user: { id, name }`, Linear's
   * and Jira's wire shape. A number that is a pull request is not an issue, so
   * it is null too. Parent, children and relations are empty: Harbour does not
   * read GitHub's sub-issues or dependencies yet, and `GET /relations` still
   * answers 422 so a caller can tell "not read" from "none".
   * @returns {Promise<Object|null>}
   */
  async issueDetail(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh || gh.pull_request) return null
    const comments = await client.listComments(repo, gh.number)
    const issue = {
      ...this._toCanonicalIssue(gh),
      trashed: false,
      parent: null,
      children: { nodes: [] },
      comments: {
        nodes: (comments || []).map(githubComment).map(({ id, body, createdAt, user, authorId }) => ({
          id, body, createdAt, user: { id: authorId, name: user },
        })),
      },
      relations: { nodes: [] },
      inverseRelations: { nodes: [] },
    }
    if (comments?.truncated) issue.truncated = { comments: true }
    return issue
  }

  // ---------------------------------------------------------------------------
  // URLs / UI capability surface
  // ---------------------------------------------------------------------------

  /**
   * GitHub "new issue" deep link. Overriding this is what makes `ui.write` true
   * (render gates "+ Add task" on it). Uses the configured default repo — the
   * per-workspace repo binding is LIN-541, so V1 is single-repo. `_urlKey`/
   * `_projectId` are accepted for interface parity but GitHub's new-issue URL is
   * repo-scoped, not project-scoped.
   */
  getCreateTaskUrl(_urlKey, _projectId) {
    const { owner, name } = parseRepo(this.repo)
    return owner && name
      ? `https://github.com/${owner}/${name}/issues/new`
      : 'https://github.com/issues/new'
  }

  /**
   * write/comments auto-derive from the base getter (getCreateTaskUrl override +
   * fetchIssueComments). Override only the abstract flags GitHub cannot back:
   * subtasks (no hierarchy) and estimates (no estimate field), plus displayName.
   * `attachments: true` (LIN-771): GitHub issues/comments carry body uploads
   * (pasted images + uploaded files on the user-content asset hosts), which the
   * host-anchored collector discovers — so attachments are a supported capability,
   * not a Linear-only one.
   *
   * `priority: false` (LIN-2052): GitHub issues have no priority. `_toCanonicalIssue` pins it to 0
   * and `updateIssue` never writes it, so the edit form must hide the control rather than render a
   * Priority select that saves as a silent no-op. Jira overrides it too: it reads priority but its
   * `updateIssue` never writes it (see jira/index.js).
   */
  get ui() {
    // LIN-2361: GitHub's real workflow-state vocabulary (GITHUB_STATES, open/closed) is a fixed
    // static array, safe to surface SYNCHRONOUSLY — unlike Linear's per-team async states(), which
    // stays `fixedStates: null` (the base class default) precisely because it cannot be.
    return { ...super.ui, estimates: false, subtasks: false, attachments: true, priority: false, displayName: 'GitHub Issues', fixedStates: GITHUB_STATES.map(s => ({ ...s })) }
  }

  // ---------------------------------------------------------------------------
  // Identity (LIN-2010)
  // ---------------------------------------------------------------------------

  get landingCatalogue() {
    return { blurb: 'your GitHub issues, from the repos you choose', order: 1 }
  }

  /**
   * `configPredicate` is a row-level gate (F1) — the same `isGitHubConfigured`
   * function reference github-projects declares below, since both share the
   * one GitHub App config.
   *
   * `newWorkspaceVerb: true` (LIN-2803): the settings add row's "as a new
   * workspace" verb is honest here because `entryCta.href` (`/auth/github`,
   * `mode=new` by default) genuinely mints a fresh container for a
   * signed-in user (`supportsFreshContainer: true`, `routes/github-auth.js`
   * — `lib/github-install-flow.js`'s `intent.fresh` branch). This mirrors
   * that same underlying capability at the identity layer rather than
   * re-deriving it; if `supportsFreshContainer` is ever turned off, this
   * flag must go with it or the verb starts lying.
   */
  get addProvider() {
    return { blockedBy: null, configPredicate: isGitHubConfigured, newWorkspaceVerb: true }
  }

  /**
   * Acceptance #4: `isGitHubConfigured` is wider than "one env var present" —
   * all five GITHUB_* vars set AND the private key structurally PEM-valid.
   */
  get entryCta() {
    return { href: '/auth/github', isConfigured: isGitHubConfigured }
  }

  // ---------------------------------------------------------------------------
  // Auth — the GitHub consumer of the LIN-562 binding seam (LIN-541)
  // ---------------------------------------------------------------------------
  //
  // GitHub auth is its OWN router (routes/github-auth.js) mounted at /auth/github
  // rather than reusing the Linear-only routes/auth.js (/auth/linear,
  // /auth/callback): GitHub login is a two-step flow (OAuth → repo picker) and
  // has no org-derived identity, so generalizing the Linear path would not be
  // byte-identical. The provider supplies the credential-ACQUISITION primitives
  // (beginAuth/completeAuth, mirroring Linear) and the router drives linkProvider.

  /**
   * Build the begin URL for the GitHub connect flow (LIN-735). This is the
   * user-to-server OAuth **authorize** URL, NOT `installations/new` — the latter
   * dead-ends for an already-installed App (GitHub shows its configure page and
   * never round-trips a `code`, the LIN-728 bug). The authorize URL ALWAYS returns
   * a `code`, so the callback can exchange it, enumerate the user's installations,
   * and re-pick a repo (re-bind) OR fall through to {@link beginInstall} when the
   * user has no installation yet. One entry now covers fresh-install, add-source,
   * and already-installed re-bind.
   *
   * No `scope` is sent — App permissions declare access, so keeping `repo` would
   * resurrect the over-grant the App migration removed (security M1, LIN-683 /
   * LIN-708). `state` is an opaque CSRF nonce; intent stays server-side (LIN-562).
   *
   * @param {{ state: string }} args
   * @returns {string} the `login/oauth/authorize?client_id=…&state=…` URL.
   * @throws {Error} if `GITHUB_CLIENT_ID` is unset.
   */
  beginAuth({ state }) {
    return buildAuthorizeUrl({ state, redirectUri: process.env.GITHUB_REDIRECT_URI })
  }

  /**
   * Build the App installation URL (`installations/new`) — the fresh-install entry
   * and the callback fallback when an authorize round-trip finds the user has no
   * installation yet (LIN-735). Kept separate from {@link beginAuth} so the
   * already-installed re-bind never lands here (where it dead-ends). `state` is the
   * same opaque CSRF nonce the authorize round-trip carries, reused so the
   * post-install callback still passes the state guard.
   *
   * @param {{ state: string }} args
   * @returns {string} the `apps/<slug>/installations/new?state=<nonce>` URL.
   * @throws {Error} if `GITHUB_APP_SLUG` is unset.
   */
  beginInstall({ state }) {
    return buildInstallUrl({ state })
  }

  /**
   * Exchange an OAuth authorization code for a GitHub access token (LIN-562).
   * Throws {@link AuthExchangeError} on a non-2xx response or an error payload —
   * GitHub returns HTTP 200 with an `{ error }` body on a bad code — so the
   * shared callback renders a clean "could not authenticate" page, not a 500.
   * @param {string} code - The authorization code from the OAuth redirect.
   * @returns {Promise<{access_token: string}>} Normalized token bag.
   */
  async completeAuth(code) {
    return exchangeOAuthCode(code, { providerName: this.name, redirectUri: process.env.GITHUB_REDIRECT_URI, fetchImpl: this.fetchImpl })
  }

  /**
   * Acquire an installation credential + identity from a GitHub App installation
   * id (LIN-709 — surface 3 of the LIN-703 App migration). Mints an installation
   * access token (surface-1 `mintInstallationToken`) and resolves the installation's
   * `account` (surface-1 `fetchInstallation`) for the workspace identity. This is
   * the App-flow replacement for `completeAuth(code)` + `fetchViewer`: an
   * installation token cannot call `/user`, so identity comes from the installation
   * itself. The route (routes/github-auth.js) drives this through the provider so
   * the acquisition seam stays consistent with beginAuth/listRepos.
   *
   * @param {string|number} installationId - the `installation_id` from the
   *   /auth/github/callback query.
   * @returns {Promise<{token: string, login: string, userId: string, installationId: string, tokenExpiresAt: string}>}
   *   `token` is the installation access token; `login`/`userId` are the
   *   installation account identity; `tokenExpiresAt` is GitHub's raw `expires_at`
   *   ISO string — the binding-shape surface (LIN-711) converts it to real ms and
   *   persists `installationId` as the re-mint key.
   */
  async completeInstallation(installationId) {
    return completeAppInstallation(installationId, { fetchImpl: this.fetchImpl })
  }

  /**
   * Re-mint the installation access token for a GitHub App binding (LIN-712 —
   * surface 6 of the LIN-703 App migration). GitHub App installation tokens are
   * short-lived (~1h) and carry NO `refresh_token`: they are RE-MINTED from the
   * App JWT + `installationId`, not exchanged via an OAuth refresh endpoint. This
   * is the refresh-middleware counterpart to {@link completeInstallation} — the
   * same `mintInstallationToken` mint, but keyed off the persisted binding rather
   * than a fresh install callback.
   *
   * Returns a credentials PATCH in the binding's own shape: `{ token,
   * tokenExpiresAt (real ms epoch), installationId }`. The caller folds it back
   * through `linkProvider`, which merges over the existing binding, so any other
   * binding-only field survives. Deliberately emits NO `refreshToken` — a GitHub
   * binding never has one, and emitting one would route it back through the
   * Linear refresh path the migration is steering it away from.
   *
   * `tokenExpiresAt` is converted to ms here (mirroring `installationExpiryMs` in
   * routes/github-auth.js) with the same strict contract: a missing/unparseable
   * expiry is a hard error, never a silent never-expires fallback.
   *
   * @param {{credentials?: {installationId?: string}}} binding - the GitHub
   *   binding to refresh; its `installationId` is the re-mint key.
   * @param {{fetchImpl?: Function, now?: number}} [opts] - injectable network/time
   *   seams (forwarded to mintInstallationToken) for deterministic tests.
   * @returns {Promise<{token: string, tokenExpiresAt: number, installationId: string}>}
   */
  async refreshCredential(binding, { fetchImpl, now } = {}) {
    const installationId = binding?.credentials?.installationId
    if (!installationId) {
      throw new Error('GitHub credential refresh: binding is missing installationId (cannot re-mint)')
    }
    const tokenBag = await mintInstallationToken(installationId, { fetchImpl: fetchImpl ?? this.fetchImpl, now })
    const tokenExpiresAt = Date.parse(tokenBag.expires_at)
    if (!Number.isFinite(tokenExpiresAt)) {
      throw new Error(`GitHub credential refresh: invalid installation token expiry: ${tokenBag.expires_at}`)
    }
    return { token: tokenBag.token, tokenExpiresAt, installationId: String(installationId) }
  }

  /**
   * The authenticated GitHub user for an OAuth token. Distinct from the boot
   * `client` (a single-account PAT for repo reads): OAuth tokens are per-user, so
   * this builds a per-token client. Implementing it also makes the settings
   * refresh/test probe validate a GitHub binding's credential.
   * @param {string} token - A GitHub OAuth/PAT access token.
   * @returns {Promise<{id: string, login: string, name: string|null}>}
   */
  async fetchViewer(token) {
    const user = await this._clientForToken(token).getAuthenticatedUser()
    return { id: String(user.id), login: user.login, name: user.name || null }
  }

  /**
   * Repositories the App installation was granted, for the post-install repo
   * picker (LIN-710). Under the GitHub App model (LIN-703) this is the install-time
   * selection — not every repo the user can reach — surfaced by the client's
   * `/installation/repositories` read. Each becomes a candidate `owner/name` scope
   * for a GitHub issues binding (LIN-541). The installation-shaped repo objects
   * carry the same `full_name`/`private` fields as the old `/user/repos` payload, so
   * the mapping below is unchanged.
   * @param {string} token - The installation access token the per-call client is
   *   built with (the OAuth user token under the legacy path; threading the
   *   installation token from the binding is LIN-711/LIN-713).
   * @returns {Promise<Array<{slug: string, name: string, private: boolean}>>}
   */
  async listRepos(token) {
    const repos = await this._clientForToken(token).listRepos()
    const mapped = repos.map(r => ({
      slug: r.full_name,
      name: r.full_name,
      private: !!r.private,
    }))
    // `.map()` builds a fresh array and does not carry over the source array's
    // own `.truncated` property (LIN-2820) — re-attach explicitly so a capped
    // client-side read never silently reads as "that's every repo" downstream.
    // Only set when true (mirrors the client): an untruncated read stays a
    // plain array, so existing exact-array assertions are unaffected.
    if (repos.truncated) mapped.truncated = true
    return mapped
  }

  /**
   * The App installations the authenticated user administers (LIN-728), used by
   * the already-installed re-bind flow. When an App is already installed, GitHub
   * does NOT re-issue a fresh `installation_id` to the callback — it round-trips
   * an OAuth `code` instead — so there is no install event to act on. This is the
   * Harbour-side path back into binding: exchange the `code` for a user token,
   * enumerate the user's installations, and re-pick a repo. The user token is for
   * DISCOVERY ONLY; the binding still mints/persists an installation token.
   * @param {string} userToken - the user-to-server OAuth token from completeAuth.
   * @returns {Promise<Array<{id: string, account: object|null}>>}
   */
  async listUserInstallations(userToken) {
    const installations = await this._clientForToken(userToken).listUserInstallations()
    const out = installations.map(i => ({ id: String(i.id), account: i.account || null }))
    // LIN-3626: `.map` builds a fresh array, so re-attach the walker's
    // truncation flag (own property, only when true) or it is silently dropped.
    if (installations.truncated) out.truncated = true
    return out
  }

  /**
   * Flatten the user's installations + their repos into the SAME repo-picker
   * shape `listRepos` emits, plus the `installationId` each repo belongs to
   * (LIN-728). The callback renders this through the existing picker; the link
   * step resolves the chosen repo's `installationId` server-side and mints the
   * installation token for it (never persisting the user token). Carrying
   * `installationId` per repo is what lets one picker span an App installed on
   * several accounts while still binding to the right installation.
   * @param {string} userToken - the user-to-server OAuth token from completeAuth.
   * @returns {Promise<Array<{slug: string, name: string, private: boolean, installationId: string}>>}
   */
  async listReboundableRepos(userToken) {
    const client = this._clientForToken(userToken)
    const installations = await client.listUserInstallations()
    const out = []
    // Aggregated across installations into a fresh array (LIN-2820) — a
    // per-installation `.truncated` from the client's page walk does not
    // survive into `out` on its own, so fold it in as we go: ANY installation
    // truncating means the aggregate is truncated too.
    // LIN-3626: the installation list itself can be truncated too.
    let truncated = !!installations.truncated
    for (const inst of installations) {
      const repos = await client.listUserInstallationRepos(inst.id)
      if (repos.truncated) truncated = true
      for (const r of repos) {
        out.push({
          slug: r.full_name,
          name: r.full_name,
          private: !!r.private,
          installationId: String(inst.id),
        })
      }
    }
    // Only set when true, mirroring listRepos above — an untruncated
    // aggregate stays a plain array, unaffected by exact-array assertions.
    if (truncated) out.truncated = true
    return out
  }

  /** LIN-2010 Phase 2: a connection is one App installation. */
  get connectionUnit() {
    return 'installation'
  }

  /** LIN-2010 Phase 2: a scope is one repository. */
  get scopeType() {
    return 'repository'
  }

  /**
   * LIN-2010 Phase 2 — thin delegation to {@link listReboundableRepos},
   * verbatim output, so `supports('listScopes')` and the generic
   * ProviderInterface surface work for GitHub without a call-site change.
   * @param {string} userToken - the user-to-server OAuth token from completeAuth.
   * @returns {Promise<Array<{slug: string, name: string, private: boolean, installationId: string}>>}
   */
  async listScopes(userToken) {
    return this.listReboundableRepos(userToken)
  }

  /**
   * LIN-3125 Phase 1 — enumerate a HELD connection's scopes from its own stored
   * installation credential. One App installation is one connection, so this is
   * {@link listRepos}'s installation-token read (`GET /installation/repositories`,
   * already offline-drivable via `_clientForToken`) with the connection's
   * `installationId` attached; `.truncated` is preserved (LIN-2820). Unlike
   * {@link listScopes} it never calls `listUserInstallations` and needs no
   * user-to-server token, so adding a source from a held connection incurs no
   * auth or install round trip.
   * @param {{token: string, installationId?: string|number}} [credentials] - the
   *   held Connection row's stored credentials.
   * @returns {Promise<Array<{slug: string, name: string, private: boolean, installationId: string|undefined}>>}
   */
  async listConnectionScopes(credentials = {}) {
    const repos = await this.listRepos(credentials.token)
    const installationId = credentials.installationId != null ? String(credentials.installationId) : undefined
    const out = repos.map(r => ({ slug: r.slug, name: r.name, private: !!r.private, installationId }))
    // Mirror listRepos: `.map()` drops the source array's own `.truncated`, so
    // re-attach it explicitly (LIN-2820).
    if (repos.truncated) out.truncated = true
    return out
  }

  /**
   * LIN-3125 Phase 1 — pure mapper from one held-enumeration row to the minimal
   * held-picker view `{ scope, label, detail?, installationId }`. No side effects
   * and no provider imports; the picker's full canonical shape is deferred, so
   * this is deliberately the plan's minimal row and nothing richer.
   * @param {{slug: string, name: string, private?: boolean, installationId?: string}} [item]
   * @returns {{scope: string, label: string, detail?: string, installationId: string|undefined}}
   */
  heldScopeView(item = {}) {
    const view = { scope: item.slug, label: item.name, installationId: item.installationId }
    if (item.private) view.detail = 'private'
    return view
  }

  /**
   * Per-token REST client (never the single-account boot client). Builds a
   * real createGitHubClient in production; a configured `clientFactory` (test/DI
   * seam, LIN-713) overrides it so the request-time path can run against the
   * in-memory fake offline. Used by the OAuth reads (fetchViewer/listRepos) and
   * by `_clientFor`'s binding-credential branch.
   */
  _clientForToken(token) {
    return this.clientFactory ? this.clientFactory(token) : createGitHubClient({ token })
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  /** @returns {Promise<Object>} the created issue (canonical shape). */
  async createIssue(scope, input = {}) {
    const { client, repo } = this._clientFor(scope)
    const gh = await client.createIssue(repo, {
      title: input.title,
      body: input.description ?? input.body ?? '',
      labels: input.labels || [],
      milestone: input.projectId != null ? Number(input.projectId) : undefined,
    })
    return this._toCanonicalIssue(gh)
  }

  /**
   * Update an issue. A canonical `state` patch maps back to GitHub's open/closed
   * (+ state_reason): terminal canceled → closed/not_planned, other terminal →
   * closed/completed, any non-terminal → reopened/open.
   *
   * `stateId` (this provider's own `open`/`closed` id, which is what BOTH PATCH
   * routes actually send after resolving a symbolic ref against `states()`) is
   * accepted as an equivalent input and mapped to the same canonical type
   * (LIN-1559 / LIN-1569): before, only `patch.state.type` was read, so a
   * `stateId` write returned 200 with the issue unmoved. An explicit
   * `patch.state.type` still wins; an unresolvable `stateId` throws a 422-shaped
   * RefResolutionError rather than being dropped.
   * @returns {Promise<Object|null>} updated issue (canonical), or null if missing.
   */
  async updateIssue(scope, issueId, patch = {}) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const ghPatch = {}
    if (patch.title != null) ghPatch.title = patch.title
    if (patch.description != null || patch.body != null) {
      ghPatch.body = patch.description ?? patch.body
    }
    // Validated whenever present, so an unknown id fails loudly even alongside a
    // canonical `state` (never a half-applied patch reported as a full success).
    const stateIdType = patch.stateId != null ? githubStateIdToCanonicalType(patch.stateId) : null
    const stateType = patch.state?.type || stateIdType
    if (stateType) {
      const type = stateType
      if (type === 'completed') { ghPatch.state = 'closed'; ghPatch.state_reason = 'completed' }
      else if (type === 'canceled' || type === 'duplicate') { ghPatch.state = 'closed'; ghPatch.state_reason = 'not_planned' }
      else { ghPatch.state = 'open'; ghPatch.state_reason = 'reopened' }
    }
    const gh = await client.updateIssue(repo, issueId, ghPatch)
    if (!gh) return null
    return this._toCanonicalIssue(gh)
  }

  /** @returns {Promise<Object>} the created comment (canonical shape). */
  async createComment(scope, issueId, body) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const c = await client.createComment(repo, issueId, body)
    if (!c) throw new Error(`Issue not found: ${issueId}`)
    return githubComment(c)
  }

  /**
   * Create a label in the repo (LIN-3092), `{ id, name, color }` as `labels()`
   * lists it, so the new `id` is at once usable by `addLabel`. `color` is six hex
   * digits without `#` (the route strips one). A taken name is GitHub's 422
   * `already_exists`, raised as LabelExistsError for the route's 409.
   * @throws {LabelExistsError}
   */
  async createLabel(scope, { name, color, description } = {}) {
    const { client, repo } = this._clientFor(scope)
    try {
      const label = await client.createLabel(repo, { name, color, description })
      return { id: label.name, name: label.name, color: label.color ?? null }
    } catch (err) {
      if (err?.status === 422 && Array.isArray(err.errors) && err.errors.some(e => e?.code === 'already_exists')) {
        throw new LabelExistsError(name)
      }
      throw err
    }
  }

  /** @returns {Promise<boolean>} */
  async addLabel(scope, issueId, label) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    return client.addLabel(repo, issueId, label)
  }

  /** @returns {Promise<boolean>} */
  async removeLabel(scope, issueId, label) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    return client.removeLabel(repo, issueId, label)
  }

  // ---------------------------------------------------------------------------
  // Write-path guard reads + the label read-modify-write primitive (LIN-1559)
  //
  // The write routes (routes/proxy.js, routes/workspace-api.js) call these
  // UNCONDITIONALLY before mutating — they are route-internal data-fetch, not
  // first-class capabilities, so like their Linear (~2148) and Local (:451)
  // equivalents they stay deliberately OFF the declared PROVIDER_SURFACE
  // (`supports()` is false for all four on EVERY provider; the declaration
  // question is LIN-1557's). Without them every GitHub-backed write route threw
  // a TypeError inside the route's `try` and answered 500 "Linear API request
  // failed" — a server error, naming the wrong backend, for a request that could
  // never succeed.
  //
  // Each mirrors the shape the routes already consume from Linear/Local. GitHub
  // Issues has no soft-delete, so `trashed` is constant false and the routes'
  // 409 branch is dead-but-correct here; a missing issue returns null (through
  // `_getIssueOrNull`, LIN-3092: the real client throws a 404 the fake never
  // did), which the routes already map to 404.
  // ---------------------------------------------------------------------------

  /**
   * Trashed probe + team scope (`{ id, trashed, team, title }` or null). `title` is
   * the issue's title, for the dispatch row's title (LIN-4036); it costs no extra request.
   *
   * `team.id` MUST be non-null: it is what the routes pass to `resolveStateInput`
   * to scope a symbolic `stateId`, which otherwise fails 422 "the issue's team
   * could not be determined". GitHub's `states()` ignores `teamId` entirely, so
   * the repo slug is a stable local placeholder that is never transmitted —
   * exactly LocalProvider's `team: { id: 'local' }` reasoning.
   * @returns {Promise<Object|null>}
   */
  async issueWriteGuard(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh) return null
    return { id: String(gh.number), trashed: false, team: { id: repo || 'github' }, title: gh.title }
  }

  /**
   * Lightweight description read (`{ id, description, trashed }` or null) for the
   * description append/replace read-modify-write. GitHub's issue body is the
   * canonical description; an absent body reads as '' (never null), so the
   * routes' `merge(issue.description || '')` sees the same empty-string floor.
   * @returns {Promise<Object|null>}
   */
  async issueDescription(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    return gh ? { id: String(gh.number), description: gh.body ?? '', trashed: false } : null
  }

  /**
   * Current label set + trashed flag (`{ id, trashed, labels: { nodes } }` or
   * null) for the label add/remove read-modify-write. GitHub labels are
   * name-keyed, so each node is `{ id: name, name }` — matching `labels()`
   * (`id = l.name`) so the routes' `currentLabelIds.includes(resolvedLabelId)`
   * compares like with like.
   * @returns {Promise<Object|null>}
   */
  async issueLabels(scope, issueId) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh) return null
    return {
      id: String(gh.number),
      trashed: false,
      labels: { nodes: (gh.labels || []).map(l => {
        const name = typeof l === 'string' ? l : l.name
        return { id: name, name }
      }) },
    }
  }

  /**
   * Write a full label set onto an issue (the write half of the label RMW).
   *
   * Applied as a DIFF over `addLabel`/`removeLabel` — GitHub's real per-label
   * endpoints — rather than a `updateIssue(repo, n, { labels })` PATCH: the whole-
   * set form is not part of the client's method surface (`client.js` exposes
   * add/remove only, and the in-memory fake's `updateIssue` ignores `labels`), so
   * a PATCH here would be both off-contract and unprovable offline. Costs one
   * REST call per CHANGED label; an unchanged set costs none.
   *
   * Returns the issueUpdate-shaped `{ success, issue }` envelope the routes echo
   * through `writeRejected` + `flattenIssue`, re-read after the diff so the echo
   * reflects the persisted labels rather than the requested ones.
   * @returns {Promise<{success: boolean, issue: Object|null}>}
   */
  async updateIssueLabels(scope, issueId, labelIds) {
    issueId = stripHashPrefix(issueId)
    const { client, repo } = this._clientFor(scope)
    const gh = await this._getIssueOrNull(client, repo, issueId)
    if (!gh) return { success: false, issue: null }
    const current = (gh.labels || []).map(l => (typeof l === 'string' ? l : l.name))
    const desired = (labelIds || []).map(id => String(id))
    for (const name of desired.filter(n => !current.includes(n))) {
      await client.addLabel(repo, issueId, name)
    }
    for (const name of current.filter(n => !desired.includes(n))) {
      await client.removeLabel(repo, issueId, name)
    }
    const fresh = await this._getIssueOrNull(client, repo, issueId)
    if (!fresh) return { success: false, issue: null }
    return { success: true, issue: this._toCanonicalIssue(fresh) }
  }
}

/** Singleton GitHub provider (client injected at boot via configure()). */
export const githubProvider = new GitHubProvider()

// Module-load self-registration (see registry.js header for the lifecycle
// rationale). Importing this module is what populates the registry under
// 'github'; the boot wiring (LIN-541) injects the authenticated client.
registerProvider(githubProvider)
