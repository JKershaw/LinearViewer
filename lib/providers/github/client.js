// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// GitHub REST client (LIN-178) — the HTTP boundary the provider reads/writes
// through.
// =============================================================================
//
// A thin wrapper over the GitHub REST API (https://api.github.com). It exposes
// HIGH-LEVEL, repo-scoped methods (listIssues, createIssue, …) so the provider
// stays free of URL/verb plumbing and so the in-memory fake (fake-client.js) can
// implement the exact same surface for tests. Every method takes the repo as an
// `owner/name` slug — the value the provider receives as its per-call token.
//
// Auth lives here (the PAT/OAuth token), not on the provider: one configured
// client serves every repo on the account. `fetchImpl` is injectable so the
// proxy-aware fetch (or a stub) can be supplied; it defaults to global fetch.

import { walkInstallationPages, installationsPath, DEFAULT_INSTALLATION_CAP } from './installation-pages.js'

const GITHUB_API_BASE = 'https://api.github.com'
// GitHub's per-page maximum. Exported so the provider caps the issue list's page
// size at the same number rather than a second copy (LIN-3092).
export const GITHUB_PER_PAGE_MAX = 100
const PER_PAGE = GITHUB_PER_PAGE_MAX
// Safety cap on a bounded page-number walk (LIN-2820), mirroring Jira's
// listAllProjects (lib/providers/jira/client.js) — a page walk over a
// `{total_count, repositories}` envelope, capped rather than unbounded, with a
// `.truncated` flag attached to the returned array so a capped read is never
// mistaken for "that's every repo".
const DEFAULT_REPO_CAP = 500
// LIN-3092: the bound on a walk over a bare-array list (an issue's comments, a
// repo's milestones or labels). Ten pages; a walk cut by it says so with
// `.truncated` on the returned array, never by silently stopping.
export const DEFAULT_LIST_CAP = 1000

/**
 * @param {{ token?: string, baseUrl?: string, fetchImpl?: Function }} [opts]
 * @returns {object} a client with the repo-scoped methods the provider calls.
 */
export function createGitHubClient({ token, baseUrl = GITHUB_API_BASE, fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch
  if (!doFetch) throw new Error('createGitHubClient: no fetch implementation available')

  async function request(method, path, body) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (token) headers.Authorization = `Bearer ${token}`
    if (body) headers['Content-Type'] = 'application/json'

    const res = await doFetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    })
    if (res.status === 204) return null
    const text = await res.text()
    const data = text ? JSON.parse(text) : null
    if (!res.ok) {
      const message = data?.message || res.statusText || `HTTP ${res.status}`
      const err = new Error(`GitHub API ${method} ${path} failed: ${message}`)
      err.status = res.status
      // LIN-3092: GitHub's validation detail (`[{ resource, code, field }]`), so a
      // caller can tell one 422 from another (createLabel's `already_exists`).
      if (Array.isArray(data?.errors)) err.errors = data.errors
      throw err
    }
    return data
  }

  const enc = encodeURIComponent

  // Repo slugs arrive as `owner/name`. Encode each segment SEPARATELY before
  // interpolating into a path so a slug carrying URL-significant characters can't
  // break out of the path or inject query params — while keeping the `/`
  // separator intact (encodeURIComponent on the whole slug would escape it to
  // %2F and 404). Used by every `/repos/${repo}/…` call below (security review
  // M4, LIN-702).
  const encRepo = (slug) => String(slug).split('/').map(enc).join('/')

  // Bounded page-number walk over a `{total_count, repositories}` envelope
  // (LIN-2820). `Link`-header walking is infeasible here: `request()` discards
  // the `Response` and every existing fetch stub omits `headers` — so this
  // walks by page NUMBER instead, keeping page 1's URL byte-identical to the
  // pre-pagination call (`pathForPage(1)` must return the exact same string it
  // always has) while page 2+ appends `&page=N`. Stops on a full read
  // (`out.length >= total_count`), a short page (fewer than `per_page` rows —
  // the honest end-of-list signal when `total_count` is absent/wrong), or the
  // safety cap. `truncated` is decided from whether more rows were known to
  // remain when the walk stopped — NOT from `out.length > cap`: `DEFAULT_REPO_CAP`
  // is an exact multiple of `PER_PAGE`, so the walk lands exactly ON the cap on
  // every production (uncustomized) call, and `>` alone would never fire there.
  // `.truncated` is attached ONLY when true — a complete, uncapped read stays a
  // plain array with no extra own property, so existing exact-array assertions
  // (`assert.deepEqual(repos, [...])`) are unaffected.
  async function walkRepoPages(pathForPage, cap) {
    const out = []
    let totalCount = out.length
    for (let page = 1; ; page++) {
      const data = await request('GET', pathForPage(page))
      const batch = data?.repositories || []
      out.push(...batch)
      totalCount = data?.total_count ?? out.length
      if (out.length >= totalCount || batch.length < PER_PAGE || out.length >= cap) break
    }
    const stoppedAtCapWithMoreRemaining = out.length >= cap && out.length < totalCount
    if (out.length > cap) out.length = cap
    if (stoppedAtCapWithMoreRemaining) out.truncated = true
    return out
  }

  // LIN-3092: bounded page-number walk over an endpoint answering a BARE array
  // (comments, milestones, labels), `per_page=100`. Stops on a short page (the
  // end of the list) or at `cap`. Reaching the cap on a full page reads ONE more
  // page to learn whether anything remains, so `.truncated` is set only when
  // something was really left unread, and never on a list that is exactly
  // `cap` long. `.truncated` is attached only when true, as walkRepoPages does.
  async function walkListPages(pathForPage, cap = DEFAULT_LIST_CAP) {
    const out = []
    for (let page = 1; ; page++) {
      const batch = (await request('GET', pathForPage(page))) || []
      if (out.length >= cap) {
        if (batch.length > 0) out.truncated = true
        break
      }
      out.push(...batch)
      if (batch.length < PER_PAGE) break
    }
    if (out.length > cap) {
      out.length = cap
      out.truncated = true
    }
    return out
  }

  const pagePath = (base, page) => `${base}${base.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`

  return {
    // The authenticated user behind the configured token (GET /user). Used by
    // the OAuth login flow (LIN-541) to derive a workspace identity and by the
    // settings refresh/test probe to validate a binding's credential.
    async getAuthenticatedUser() {
      return request('GET', '/user')
    },
    // Repositories the App installation was granted (GET /installation/repositories,
    // LIN-710). Under the GitHub App model (LIN-703) the repo picker is constrained
    // to the repos selected at install time, NOT every repo the user can reach — so
    // this reads the installation's repositories with the installation token the
    // client was constructed with, replacing the old OAuth `/user/repos` listing.
    // The endpoint wraps its result in a `{ total_count, repositories: [...] }`
    // envelope (unlike `/user/repos`' bare array), so unwrap `repositories` here and
    // keep returning a bare array — the provider's mapping and the fake client stay
    // unchanged. Drives the post-install repo picker — a GitHub issues binding is
    // scoped to one `owner/name` repo (LIN-541).
    async listRepos({ cap = DEFAULT_REPO_CAP } = {}) {
      const out = await walkRepoPages(
        (page) => page === 1
          ? `/installation/repositories?per_page=${PER_PAGE}`
          : `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
        cap
      )
      if (out.truncated) {
        console.warn(`GitHub listRepos: hit the ${cap}-repo cap with more repositories remaining on the installation — results are truncated, not exhaustive`)
      }
      return out
    },
    // The App installations the AUTHENTICATED USER can administer (GET
    // /user/installations, LIN-728). Distinct from listRepos: this is a
    // user-token read used ONLY by the already-installed re-bind flow to
    // enumerate which installations exist when no fresh `installation_id` comes
    // back (the App is already installed, so GitHub issues an OAuth `code`
    // instead). The endpoint wraps its result in a `{ total_count, installations:
    // [...] }` envelope, so unwrap `installations` and return a bare array. The
    // user token here is for DISCOVERY only — the binding still mints/persists an
    // installation token (LIN-711) at link time.
    //
    // LIN-3626: walks the pages (bounded, shared walker) instead of reading one
    // page of 100; `.truncated` rides on the returned array when the bound was
    // hit with more remaining. A failure on any page throws.
    async listUserInstallations({ cap = DEFAULT_INSTALLATION_CAP } = {}) {
      const out = await walkInstallationPages((page) => request('GET', installationsPath(page)), { cap })
      if (out.truncated) {
        console.warn(`GitHub listUserInstallations: hit the ${cap}-installation cap with more installations remaining — results are truncated, not exhaustive`)
      }
      return out
    },
    // The repos the authenticated user can reach through ONE installation (GET
    // /user/installations/{id}/repositories, LIN-728). Same `{ total_count,
    // repositories: [...] }` envelope as listRepos' endpoint, so unwrap
    // `repositories`. Paired with listUserInstallations to rebuild the same repo
    // picker for an already-installed App.
    async listUserInstallationRepos(installationId, { cap = DEFAULT_REPO_CAP } = {}) {
      const out = await walkRepoPages(
        (page) => page === 1
          ? `/user/installations/${enc(installationId)}/repositories?per_page=${PER_PAGE}`
          : `/user/installations/${enc(installationId)}/repositories?per_page=${PER_PAGE}&page=${page}`,
        cap
      )
      if (out.truncated) {
        console.warn(`GitHub listUserInstallationRepos: hit the ${cap}-repo cap with more repositories remaining on installation ${installationId} — results are truncated, not exhaustive`)
      }
      return out
    },
    // GitHub's issues list also returns pull requests; filter them out so only
    // real issues reach the canonical model (PRs carry a `pull_request` key).
    async listIssues(repo) {
      const issues = await request('GET', `/repos/${encRepo(repo)}/issues?state=all&per_page=${PER_PAGE}`)
      return (issues || []).filter(i => !i.pull_request)
    },
    // LIN-3092: ONE page of the repo's issues for the agent API's list, RAW:
    // pull requests are left in, because the caller decides whether another page
    // exists from the raw length (dropping PRs here would shorten a full page and
    // end the walk early). `state` is open | closed | all.
    async listIssuesPage(repo, { state = 'open', page = 1, perPage = PER_PAGE } = {}) {
      const query = `state=${enc(state)}&per_page=${enc(perPage)}&page=${enc(page)}`
      return (await request('GET', `/repos/${encRepo(repo)}/issues?${query}`)) || []
    },
    async getIssue(repo, number) {
      return request('GET', `/repos/${encRepo(repo)}/issues/${enc(number)}`)
    },
    // LIN-3092: every comment, oldest first (GitHub's own order), by the bounded
    // walk. It was a single read of the first 100, silently cut there.
    async listComments(repo, number, { cap = DEFAULT_LIST_CAP } = {}) {
      return walkListPages((page) => pagePath(`/repos/${encRepo(repo)}/issues/${enc(number)}/comments`, page), cap)
    },
    // The board's milestone read (all states, one page): fetchProjects depends on
    // exactly this, so LIN-3092 leaves it alone.
    async listMilestones(repo) {
      return request('GET', `/repos/${encRepo(repo)}/milestones?state=all&per_page=${PER_PAGE}`)
    },
    // LIN-3092: EVERY milestone, open and closed, by the bounded walk. A
    // projectId read from the agent API's /projects must resolve on a write
    // (routes/proxy.js resolveProjectInput), so that resolution reads this, not
    // the board's one-page listMilestones.
    async listAllMilestones(repo, { cap = DEFAULT_LIST_CAP } = {}) {
      return walkListPages((page) => pagePath(`/repos/${encRepo(repo)}/milestones?state=all`, page), cap)
    },
    // LIN-3092: the repo's OPEN milestones, every page (the agent API's projects).
    async listOpenMilestones(repo, { cap = DEFAULT_LIST_CAP } = {}) {
      return walkListPages((page) => pagePath(`/repos/${encRepo(repo)}/milestones?state=open`, page), cap)
    },
    // LIN-3092: every label, not the first 100, so a label created past the
    // hundredth still resolves by name.
    async listLabels(repo, { cap = DEFAULT_LIST_CAP } = {}) {
      return walkListPages((page) => pagePath(`/repos/${encRepo(repo)}/labels`, page), cap)
    },
    // LIN-3092: create a label. A name already taken answers 422 with
    // `errors: [{ code: 'already_exists' }]`, carried on the thrown error.
    async createLabel(repo, { name, color, description } = {}) {
      const body = { name }
      if (color != null) body.color = color
      if (description != null) body.description = description
      return request('POST', `/repos/${encRepo(repo)}/labels`, body)
    },
    // LIN-3092: a public user read by login (GET /users/{login}). The agent
    // API's viewer reads the App's bot account this way, since an installation
    // token cannot read /user.
    async getUser(login) {
      return request('GET', `/users/${enc(login)}`)
    },
    async searchIssues(repo, query) {
      const q = enc(`repo:${repo} is:issue ${query}`)
      const result = await request('GET', `/search/issues?q=${q}`)
      return (result?.items || []).filter(i => !i.pull_request)
    },
    async createIssue(repo, { title, body, labels, milestone } = {}) {
      return request('POST', `/repos/${encRepo(repo)}/issues`, { title, body, labels, milestone })
    },
    async updateIssue(repo, number, patch) {
      return request('PATCH', `/repos/${encRepo(repo)}/issues/${number}`, patch)
    },
    async createComment(repo, number, body) {
      return request('POST', `/repos/${encRepo(repo)}/issues/${number}/comments`, { body })
    },
    async addLabel(repo, number, label) {
      await request('POST', `/repos/${encRepo(repo)}/issues/${number}/labels`, { labels: [label] })
      return true
    },
    async removeLabel(repo, number, label) {
      await request('DELETE', `/repos/${encRepo(repo)}/issues/${number}/labels/${enc(label)}`)
      return true
    },
  }
}
