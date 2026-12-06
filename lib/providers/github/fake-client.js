// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// In-memory fake GitHub client (LIN-178) — the test seam.
// =============================================================================
//
// Implements the SAME repo-scoped surface as createGitHubClient (client.js) over
// an in-memory, mutable store, so the provider's reads AND writes can be driven
// end-to-end with no network and no auth. It returns GitHub-REST-shaped objects
// (snake_case `created_at`/`html_url`/`state_reason`, `labels: [{name}]`,
// `user: {login}`, `milestone: {number,title}`) so the provider's mapping code
// runs unchanged against fake and real backends alike — this is what lets the
// E2E be a genuine second-backend proof rather than a mock short-circuit.
//
// Seed shape (per repo slug):
//   { issues: [ghIssue...], milestones: [ghMilestone...], labels: [ghLabel...] }
// Issue numbers auto-assign on createIssue; comment ids auto-increment.

import { GITHUB_PER_PAGE_MAX as PER_PAGE, DEFAULT_LIST_CAP } from './client.js'

// The ONE cap rule for every list the fake answers (the real client's
// walkListPages contract): at most `cap` rows, and `.truncated` set only when
// rows were really left out, never on a list exactly `cap` long.
function capped(rows, cap) {
  if (rows.length <= cap) return rows
  const out = rows.slice(0, cap)
  out.truncated = true
  return out
}

function htmlUrl(repo, number) {
  return `https://github.com/${repo}/issues/${number}`
}

/**
 * @param {Object<string, {issues?: Array, milestones?: Array, labels?: Array}>} seed
 *   keyed by `owner/name` repo slug.
 * @returns {object} a fake client with the createGitHubClient method surface.
 */
export function createFakeGitHubClient(seed = {}) {
  // Account-level seed for the OAuth/login surface (LIN-541): the authenticated
  // user and the repo list the picker shows. Read off reserved `_user`/`_repos`
  // keys so they don't collide with per-repo issue partitions below.
  const account = {
    user: seed._user || { id: 1, login: 'tester', name: 'Tester' },
    repos: seed._repos || [],
    // The user's App installations for the already-installed re-bind flow
    // (LIN-728). Reserved `_installations` seed key, shaped like GitHub's
    // `GET /user/installations` + `/user/installations/{id}/repositories`:
    //   [{ id, account: {login}, repositories: [{full_name, private}] }]
    installations: seed._installations || [],
    // LIN-3092: public user accounts by login (GET /users/{login}), for the App's
    // bot identity the agent API's viewer reads. Reserved `_users` seed key:
    //   { 'harbour-app[bot]': { id, login, type: 'Bot' } }
    users: seed._users || {},
  }

  // Deep-ish clone so callers can reuse a seed literal across tests without the
  // fake mutating it. Each repo gets its own mutable partition.
  const repos = {}
  for (const [slug, data] of Object.entries(seed)) {
    if (slug === '_user' || slug === '_repos' || slug === '_installations' || slug === '_users') continue
    repos[slug] = {
      issues: (data.issues || []).map(i => ({ ...i, labels: (i.labels || []).map(l => (typeof l === 'string' ? { name: l } : { ...l })) })),
      milestones: (data.milestones || []).map(m => ({ ...m })),
      labels: (data.labels || []).map(l => ({ ...l })),
      comments: {}, // number -> [comment]
      _nextNumber: Math.max(0, ...(data.issues || []).map(i => i.number || 0)) + 1,
      _nextCommentId: 1,
    }
    for (const i of data.issues || []) {
      repos[slug].comments[i.number] = (i.comments || []).map(c => ({ ...c }))
    }
  }

  function repo(slug) {
    if (!repos[slug]) {
      repos[slug] = { issues: [], milestones: [], labels: [], comments: {}, _nextNumber: 1, _nextCommentId: 1 }
    }
    return repos[slug]
  }

  function find(slug, number) {
    return repo(slug).issues.find(i => String(i.number) === String(number)) || null
  }

  return {
    async getAuthenticatedUser() {
      return { ...account.user }
    },
    async listRepos() {
      return account.repos.map(r => ({ ...r }))
    },
    async listUserInstallations() {
      return account.installations.map(i => ({ id: i.id, account: i.account ? { ...i.account } : null }))
    },
    async listUserInstallationRepos(installationId) {
      const inst = account.installations.find(i => String(i.id) === String(installationId))
      return (inst?.repositories || []).map(r => ({ ...r }))
    },
    async listIssues(slug) {
      return repo(slug).issues.filter(i => !i.pull_request).map(i => ({ ...i }))
    },
    // LIN-3092: one RAW page, as the real client answers it: pull requests stay
    // in (a seeded issue with `pull_request` set is a PR), newest first like
    // GitHub's default sort.
    async listIssuesPage(slug, { state = 'open', page = 1, perPage = 100 } = {}) {
      const matching = repo(slug).issues
        .filter(i => state === 'all' || (i.state || 'open') === state)
        .sort((a, b) => b.number - a.number)
      const start = (page - 1) * perPage
      return matching.slice(start, start + perPage).map(i => ({ ...i }))
    },
    // Null for a missing issue. NOTE: the real client THROWS `status: 404`
    // instead; the provider's `_getIssueOrNull` makes both read as null, and its
    // tests drive a throwing stub, since this fake passes either way.
    async getIssue(slug, number) {
      const i = find(slug, number)
      return i ? { ...i } : null
    },
    async listComments(slug, number, { cap = DEFAULT_LIST_CAP } = {}) {
      return capped((repo(slug).comments[number] || []).map(c => ({ ...c })), cap)
    },
    // The board's read: ONE page of 100, as the real client answers it.
    async listMilestones(slug) {
      return repo(slug).milestones.slice(0, PER_PAGE).map(m => ({ ...m }))
    },
    async listAllMilestones(slug, { cap = DEFAULT_LIST_CAP } = {}) {
      return capped(repo(slug).milestones.map(m => ({ ...m })), cap)
    },
    async listOpenMilestones(slug, { cap = DEFAULT_LIST_CAP } = {}) {
      return capped(repo(slug).milestones.filter(m => (m.state || 'open') === 'open').map(m => ({ ...m })), cap)
    },
    async listLabels(slug, { cap = DEFAULT_LIST_CAP } = {}) {
      return capped(repo(slug).labels.map(l => ({ ...l })), cap)
    },
    // LIN-3092: a taken name (case-insensitive, as GitHub compares) throws the
    // real client's error shape for GitHub's 422.
    async createLabel(slug, { name, color, description } = {}) {
      const r = repo(slug)
      if (r.labels.some(l => String(l.name).toLowerCase() === String(name).toLowerCase())) {
        const err = new Error(`GitHub API POST /repos/${slug}/labels failed: Validation Failed`)
        err.status = 422
        err.errors = [{ resource: 'Label', code: 'already_exists', field: 'name' }]
        throw err
      }
      const label = { id: r.labels.length + 1, name, color: color ?? 'ededed', description: description ?? null }
      r.labels.push(label)
      return { ...label }
    },
    async getUser(login) {
      const user = account.users[login]
      if (!user) {
        const err = new Error(`GitHub API GET /users/${login} failed: Not Found`)
        err.status = 404
        throw err
      }
      return { ...user }
    },
    async searchIssues(slug, query) {
      const q = String(query || '').toLowerCase()
      return repo(slug).issues
        .filter(i => !i.pull_request)
        .filter(i => `${i.title} ${i.body || ''}`.toLowerCase().includes(q))
        .map(i => ({ ...i }))
    },
    async createIssue(slug, { title, body = '', labels = [], milestone } = {}) {
      const r = repo(slug)
      const number = r._nextNumber++
      const ms = milestone != null ? r.milestones.find(m => m.number === Number(milestone)) || null : null
      const issue = {
        number,
        title,
        body,
        state: 'open',
        state_reason: null,
        html_url: htmlUrl(slug, number),
        created_at: '2026-01-01T00:00:00Z',
        closed_at: null,
        user: { login: 'tester' },
        assignee: null,
        labels: labels.map(name => ({ name })),
        milestone: ms,
      }
      r.issues.push(issue)
      r.comments[number] = []
      return { ...issue }
    },
    async updateIssue(slug, number, patch = {}) {
      const i = find(slug, number)
      if (!i) return null
      if (patch.title != null) i.title = patch.title
      if (patch.body != null) i.body = patch.body
      if (patch.state) {
        i.state = patch.state
        i.state_reason = patch.state_reason ?? null
        i.closed_at = patch.state === 'closed' ? '2026-02-01T00:00:00Z' : null
      }
      return { ...i }
    },
    async createComment(slug, number, body) {
      const i = find(slug, number)
      if (!i) return null
      const r = repo(slug)
      const comment = { id: r._nextCommentId++, body, created_at: '2026-01-02T00:00:00Z', user: { login: 'tester' } }
      r.comments[number] = r.comments[number] || []
      r.comments[number].push(comment)
      return { ...comment }
    },
    async addLabel(slug, number, label) {
      const i = find(slug, number)
      if (!i) return false
      i.labels = i.labels || []
      if (!i.labels.some(l => l.name === label)) i.labels.push({ name: label })
      return true
    },
    async removeLabel(slug, number, label) {
      const i = find(slug, number)
      if (!i) return false
      i.labels = (i.labels || []).filter(l => l.name !== label)
      return true
    },
  }
}
