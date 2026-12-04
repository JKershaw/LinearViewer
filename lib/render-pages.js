/**
 * Standalone page renderers for non-dashboard pages.
 *
 * Renders full HTML documents for:
 * - Login page (unauthenticated users)
 * - Error pages (generic errors, workspace not found)
 *
 * LIN-4567 (LIN-4342 piece 6): every page here sits in the public frame (`renderPublicFrame`, lib/components/frame.js):
 * no rail, the band with the wordmark, a way back and Sign in (or, signed in, the way to the viewer's Home), the same
 * footer as every page, and the tab title `<Page> · Harbour`. The page's own heading is the frame's one h1 (it was an
 * `error-title` h2 under a "Harbour" h1). The viewer comes from the request (`currentFrameViewer`), so none of the
 * ~170 call sites passes it.
 */

import { escapeHtml } from './utils/html.js'
import { renderPublicFrame } from './components/frame.js'
import { renderActionControl } from './components/post-only.js'
import { plainFormHtml } from './components/plain-page.js'
import { classifyUpstreamError, describeSourceFailure } from './errors.js'
import { isJiraOAuthConfigured } from './providers/jira/oauth.js'
import { getProvider } from './providers/index.js'
import { OPENROUTER_CONSENT_BLAST_RADIUS_COPY } from './render-settings.js'
import { settingsAreaUrl } from './settings-areas.js'
import { sourceNoticeRemedy } from './render.js'

/**
 * Render a small, safe diagnostic block for an error page. Surfaces only the
 * classified vocabulary (reason · type · code · time) — never tokens, secrets,
 * or raw upstream bodies — so a user can quote it in a bug report and the `time`
 * lines up with the server log. Returns '' when no diagnostic is supplied, so
 * existing callers are unaffected.
 *
 * LIN-3775: optional `source` (which provider/repo failed) and `reference` (the
 * short id also written to the server log) add two rows, each with a testid. Both
 * absent ⇒ the original four-row output, byte-identical.
 * @param {{detail?: string, category?: string, retryable?: boolean, code?: string, time?: string, source?: string, reference?: string}} [diagnostic]
 * @returns {string} HTML fragment (possibly empty)
 */
function renderDiagnosticBlock(diagnostic) {
  if (!diagnostic) return ''
  const rows = [
    ['Reason', diagnostic.detail],
    ['Source', diagnostic.source, 'error-detail-source'],
    ['Type', diagnostic.category && `${diagnostic.category}${diagnostic.retryable ? ' · retryable' : ''}`],
    ['Code', diagnostic.code],
    ['Reference', diagnostic.reference, 'error-detail-reference'],
    ['Time', diagnostic.time]
  ].filter(([, v]) => v)
  if (rows.length === 0) return ''
  return `<div class="error-details" role="note">
      ${rows.map(([k, v, testid]) =>
        `<div class="error-detail-row"${testid ? ` data-testid="${testid}"` : ''}><span class="error-detail-key">${escapeHtml(k)}</span> <span class="error-detail-value">${escapeHtml(String(v))}</span></div>`
      ).join('\n      ')}
    </div>`
}

/**
 * The "create a local workspace" form (LIN-3956): a POST to the non-OAuth bootstrap
 * (`POST /workspace/new`). Available regardless of Linear/PAT auth config so local onboarding never
 * depends on OAuth being set up. Mirrors the no-CSRF form convention of `/workspace/:urlKey/remove`.
 * One spec, two renderings: the Account home `form` section, and the CTA below it.
 */
export const LOCAL_WORKSPACE_FORM = {
  action: '/workspace/new',
  method: 'POST',
  fields: [{ name: 'name', label: 'Workspace name', value: '', placeholder: 'Local Workspace', maxlength: 50 }],
  submitLabel: 'Create a local workspace',
}

/**
 * Render the "create a local workspace" CTA: `LOCAL_WORKSPACE_FORM` in the shared form markup. The
 * `local-workspace-cta` class is a no-style hook (LIN-461 precedent): the `.local-workspace-*` rules
 * are gone, and this page takes the shared field and button look.
 * @returns {string} HTML fragment
 */
export function renderLocalWorkspaceCta() {
  return plainFormHtml({ ...LOCAL_WORKSPACE_FORM, className: 'local-workspace-cta' })
}

/**
 * Render the login page.
 *
 * NOT REACHED IN PRODUCTION (LIN-1890 research S2). The live `/` renders
 * `renderLandingPage` → `renderLandingHero`; nothing routes here. The Jira CTA
 * below is therefore a CONSISTENCY edit, kept so a future re-activation of this
 * renderer does not silently ship a login page missing a provider the rest of
 * the app offers. Do not read its presence as evidence this is an entry surface
 * — `lib/components/landing-hero.js` and `lib/components/navbar.js` are.
 *
 * @returns {string} Full HTML document
 */
export function renderLoginPage(options = {}) {
  // GitHub login is offered only when its OAuth app is configured (LIN-541),
  // mirroring how /auth/github 503s when the env vars are missing. Jira is
  // gated the same way, on its provider-owned predicate (LIN-1890).
  // LIN-2010 (carried correction N1): this page has no server.js call site — it
  // is production-dead (see the doc comment above) — so its default param IS
  // the gate; the inline `process.env.GITHUB_CLIENT_ID` read is replaced with
  // the registry-mediated predicate directly here, not at a call site.
  const {
    githubEnabled = getProvider('github')?.entryCta?.isConfigured(),
    jiraEnabled = isJiraOAuthConfigured(),
  } = options
  const githubButton = githubEnabled
    ? renderActionControl({ href: getProvider('github')?.entryCta?.href, label: 'Continue with GitHub', className: 'login-button login-button-github', attrs: 'data-testid="login-github"' })
    : ''
  const jiraButton = jiraEnabled
    ? renderActionControl({ href: getProvider('jira')?.entryCta?.href, label: 'Continue with Jira', className: 'login-button login-button-jira', attrs: 'data-testid="login-jira"' })
    : ''
  return renderPublicFrame({
    title: 'Sign in',
    stylesheets: ['/style.css'],
    content: `<div class="login-container">
    <p>Sign in to view your projects</p>
    ${renderActionControl({ href: '/auth/linear', label: 'Login with Linear', className: 'login-button' })}
    ${githubButton}
    ${jiraButton}
    ${renderLocalWorkspaceCta()}
  </div>`
  })
}

// Rows above this count get a client-side filter input (LIN-2820). Pinned
// exactly — the ticket's "~8" is approximate, tests pin this cutoff.
const REPO_PICKER_FILTER_THRESHOLD = 8

/** Build a `https://github.com/settings/installations/<id>` configure-page link, or the fallback. */
function repoPickerAddMoreHref(installationId, fallbackInstallHref) {
  return installationId
    ? `https://github.com/settings/installations/${escapeHtml(installationId)}`
    : escapeHtml(fallbackInstallHref)
}

/**
 * The "add more repositories" affordance — shared between the list and the empty state. Its fallback (no installation
 * id) is the begin route, which is POST only since LIN-4682; it stays a link because it can sit inside the picker's
 * form and forms cannot nest, so it lands on the begin route's Continue page: one more click on a rare path.
 */
function repoPickerAddMoreLink(installationId, fallbackInstallHref) {
  return `<a class="repo-picker-add-link" href="${repoPickerAddMoreHref(installationId, fallbackInstallHref)}">Don't see the repo? Add it to the Harbour app on GitHub, then come back.</a>`
}

/**
 * The repo-picker filter's inline script body (LIN-2820). Exported so the app
 * CSP can pin its hash (LIN-3420); whitespace is part of the hash, so the
 * markup interpolates this constant rather than restating it.
 */
export const REPO_PICKER_FILTER_SCRIPT_BODY = `(function(){
            var input = document.querySelector('.repo-picker-filter');
            var rows = document.querySelectorAll('.repo-picker-row');
            if (!input || !rows.length) return;
            input.addEventListener('input', function(){
              var q = input.value.trim().toLowerCase();
              rows.forEach(function(row){
                var text = row.textContent.toLowerCase();
                row.hidden = q.length > 0 && text.indexOf(q) === -1;
              });
            });
          })();`

/**
 * Render the post-OAuth GitHub repository picker (LIN-541; radio-list layout +
 * grant explanation, LIN-2820).
 *
 * Step 2 of the GitHub login flow: the user has authorized, and now chooses
 * which repository's issues to bind. Submitting POSTs the `owner/name` slug to
 * `/auth/github/link`, which writes the binding (the credential is already held
 * server-side in the session, never round-tripped through this form).
 *
 * The picker lists exactly the repos this Harbour installation was GRANTED on
 * GitHub (the install-time "Only select repositories" choice) — not every repo
 * the user can reach — so every render also carries an obvious way to change
 * that grant: a link to the installation's GitHub configure page (per
 * installation, when grouped), falling back to Harbour's own `/auth/github`
 * begin route when no installation id is known (never `buildInstallUrl`
 * directly — it needs env/nonce state this renderer does not safely have).
 *
 * @param {Array<{slug: string, name: string, private?: boolean, installationId?: string}>} repos
 *   `installationId` is present only on the already-installed re-bind path
 *   (LIN-728); when repos span more than one installation the rows are grouped
 *   by installationId (LIN-2820 — was the re-derived slug owner, which
 *   collapsed the same-owner-different-installation edge case) so the user can
 *   tell same-named repos on different accounts/installations apart.
 * @param {{mode?: string, login?: string, installationId?: string, fallbackInstallHref?: string, truncated?: boolean, formAction?: string}} [options]
 *   `installationId` — known only on the fresh-install path (the re-bind path's
 *   rows already carry their own per-row `installationId`). `truncated` — true
 *   when the client's bounded page walk stopped before reading every granted
 *   repo; surfaced as an honest "showing first N" note rather than a silent cap.
 *   `formAction` (LIN-3125 Phase 3) — the picker form's POST target; defaults to
 *   today's `/auth/github/link` so every existing caller is byte-identical. The
 *   held picker passes `/connect/:provider/held/bind`.
 * @returns {string} Full HTML document
 */
export function renderGitHubRepoSelectPage(repos = [], options = {}) {
  const { mode = 'new', login = '', installationId = '', fallbackInstallHref = '/auth/github', truncated = false, formAction = '/auth/github/link' } = options
  const heading = mode === 'add-source' ? 'Add a GitHub repository' : 'Choose a GitHub repository'
  const subtitle = login
    ? `Signed in as ${escapeHtml(login)}. Below are the repositories this Harbour installation has been granted on GitHub.`
    : 'Below are the repositories this Harbour installation has been granted on GitHub.'

  // The form ALWAYS submits only the `repo` slug — the server maps repo ->
  // installation from the session pending (no client trust). Slug + private
  // marker stay in ONE text node (never split across tags) so "(private)"
  // reads as plain adjacent text, matching the pre-existing escaping contract.
  const row = (r) => `<label class="repo-picker-row">
          <input type="radio" name="repo" value="${escapeHtml(r.slug)}" required>
          <span class="repo-picker-slug">${escapeHtml(r.name)}${r.private ? ' (private)' : ''}</span>
        </label>`

  const installationIds = [...new Set(repos.map(r => r.installationId).filter(Boolean))]
  const installationCount = installationIds.length

  let listInnerHtml
  if (installationCount > 1) {
    // Group by installationId (LIN-2820) — the section HEADING text still comes
    // from the slug-derived owner (no `account` object survives to this layer;
    // re-introducing it is out of scope), but the grouping key is the real
    // installation id, so two installations sharing an owner name no longer
    // collapse into one section.
    const byInstallation = new Map()
    for (const r of repos) {
      if (!byInstallation.has(r.installationId)) byInstallation.set(r.installationId, [])
      byInstallation.get(r.installationId).push(r)
    }
    listInnerHtml = [...byInstallation.entries()]
      .map(([instId, rs]) => {
        const owner = String(rs[0]?.slug || '').split('/')[0] || 'GitHub'
        return `<div class="repo-picker-group">
          <h3 class="repo-picker-group-heading">${escapeHtml(owner)}</h3>
          ${repoPickerAddMoreLink(instId, fallbackInstallHref)}
          ${rs.map(row).join('\n          ')}
        </div>`
      })
      .join('\n        ')
  } else {
    listInnerHtml = repos.map(row).join('\n        ')
  }

  // Single-section add-more link: the one shared installation id on the
  // re-bind path's rows (when there is exactly one), else the fresh-install
  // path's own `installationId` option, else the fallback begin route.
  const singleSectionInstallationId = installationCount === 1 ? installationIds[0] : installationId
  const addMoreLinkHtml = installationCount > 1 ? '' : repoPickerAddMoreLink(singleSectionInstallationId, fallbackInstallHref)

  const filterHtml = repos.length > REPO_PICKER_FILTER_THRESHOLD
    ? `<input type="search" class="repo-picker-filter" data-testid="github-repo-filter" placeholder="Filter repositories…">`
    : ''

  const truncatedNoteHtml = truncated
    ? `<p class="repo-picker-truncated-note">Showing the first repositories found — some may be missing; add or remove access on GitHub and come back.</p>`
    : ''

  // Inline IIFE filter (LIN-2820) — mirrors render-settings.js's page-scoped
  // inline listener (renderPage's `scripts` option only accepts `<script src>`
  // hrefs; the app CSP (lib/security-headers.js, LIN-3420) pins this body by
  // hash, so it is exported as a constant beside the markup). Matches against
  // each row's visible slug text and toggles the native `hidden` attribute.
  const filterScriptHtml = filterHtml
    ? `<script>${REPO_PICKER_FILTER_SCRIPT_BODY}</script>`
    : ''

  // LIN-3192: `data-submit-once` + /form-behaviours.js make a double-clicked
  // "Connect repository" send ONE POST. Each POST to either action (the link
  // arm or the held new-workspace bind) can create its own container, referent
  // and owner edge, and the session keeps only one. Client-side only, by
  // decision: no-JS / two-tab / retry submits stay unguarded server-side.
  const body = repos.length === 0
    ? `<p class="error-message">No repositories were found for your GitHub account.</p>
    ${repoPickerAddMoreLink(installationId, fallbackInstallHref)}
    <a href="/" class="login-button">Go to homepage</a>`
    : `<form action="${escapeHtml(formAction)}" method="POST" class="github-repo-form" data-testid="github-repo-form" data-submit-once>
      <span class="field-label" id="github-repo-select-label">Repository</span>
      ${addMoreLinkHtml}
      ${filterHtml}
      <div class="repo-picker-list" id="github-repo-select" data-testid="github-repo-select" role="radiogroup" aria-labelledby="github-repo-select-label">
        ${listInnerHtml}
      </div>
      ${truncatedNoteHtml}
      <button type="submit" class="login-button" data-testid="github-repo-submit">Connect repository</button>
    </form>${filterScriptHtml}`

  return renderPublicFrame({
    title: heading,
    stylesheets: ['/style.css'],
    scripts: ['/form-behaviours.js'],
    content: `<div class="login-container" data-testid="github-repo-select-page">
    <p>${subtitle}</p>
    ${body}
  </div>`
  })
}

/**
 * Render the post-install GitHub Projects board picker (LIN-560 Session 2).
 *
 * Step 2 of the GitHub Projects connect flow: the user has installed/configured
 * the shared GitHub App, and now chooses which Projects v2 board to bind.
 * Submitting POSTs the `org/projectNumber` slug to `/auth/github-projects/link`,
 * which writes the binding (the installation credential is already held
 * server-side in the session, never round-tripped through this form).
 *
 * The empty state is deliberately informative: an installation with no readable
 * boards almost always means the GitHub App was not granted the **Projects (read)**
 * permission — the operational prerequisite — so the page says so rather than a
 * bare "none found".
 *
 * @param {Array<{login: string, number: number, title?: string, url?: string|null, shortDescription?: string|null}>} boards
 * @param {{mode?: string, login?: string, formAction?: string, truncated?: boolean}} [options]
 *   `truncated` (LIN-3626) shows a note that the installation list was cut at its bound.
 *   `formAction` (LIN-3125 Phase 3) — defaults to today's
 *   `/auth/github-projects/link` so existing callers are byte-identical.
 * @returns {string} Full HTML document
 */
export function renderGitHubProjectSelectPage(boards = [], options = {}) {
  const { mode = 'new', login = '', formAction = '/auth/github-projects/link', truncated = false } = options
  const heading = mode === 'add-source' ? 'Add a GitHub project board' : 'Choose a GitHub project board'
  const subtitle = login
    ? `Installed for ${escapeHtml(login)}. Pick the Projects v2 board to connect.`
    : 'Pick the Projects v2 board to connect.'

  // The form ALWAYS submits only the `org/projectNumber` slug. Each board's owner
  // is its `login` and its identifier its `number`; the visible label is the
  // board's title (falling back to the slug) so same-numbered boards on different
  // owners stay distinguishable.
  const option = (b) => {
    const slug = `${b.login}/${b.number}`
    const label = b.title ? `${b.title} (${slug})` : slug
    return `<option value="${escapeHtml(slug)}">${escapeHtml(label)}</option>`
  }
  const optionsHtml = boards.map(option).join('\n        ')

  // LIN-3626: the installation list feeding this picker can be cut at the walk's
  // bound; say so rather than present a partial list as complete. Plain <p>, no
  // inline script/style (LIN-3420 CSP hash pins).
  const truncatedNoteHtml = truncated
    ? `\n    <p class="repo-picker-truncated-note">Showing boards from the first installations found — some may be missing; remove access you no longer need on GitHub and come back.</p>`
    : ''

  // LIN-3192: one POST per click, as on the repo picker above.
  const body = boards.length === 0
    ? `<p class="error-message">No Projects v2 boards were found for this installation. Make sure the Harbour GitHub App is granted the <strong>Projects (read)</strong> permission, then try again.</p>
    ${renderActionControl({ href: '/auth/github-projects', label: 'Try again', className: 'login-button' })}`
    : `<form action="${escapeHtml(formAction)}" method="POST" class="github-repo-form" data-testid="github-projects-board-form" data-submit-once>
      <label class="field-label" for="github-projects-board-select">Project board</label>
      <select name="board" id="github-projects-board-select" class="github-repo-select" data-testid="github-projects-board-select" required>
        ${optionsHtml}
      </select>
      <button type="submit" class="login-button" data-testid="github-projects-board-submit">Connect board</button>
    </form>`

  return renderPublicFrame({
    title: heading,
    stylesheets: ['/style.css'],
    scripts: ['/form-behaviours.js'],
    content: `<div class="login-container" data-testid="github-projects-board-select-page">
    <p>${subtitle}</p>${truncatedNoteHtml}
    ${body}
  </div>`
  })
}

/**
 * Render the Jira API-token Basic-auth link form (landed by LIN-1885).
 *
 * This is ONE of Jira's two auth shapes, not a phase the provider is still in:
 * LIN-1887/LIN-1890 added OAuth 2.0 3LO alongside it, whose own site picker is
 * `renderJiraSiteSelectPage`, further down this file. The "Phase 1" framing this
 * docblock used to carry described the provider's state in 2026-07 and stopped
 * being true; it is the same stale-phase claim LIN-2302 stripped from
 * `lib/providers/models.js` and `lib/providers/jira/index.js`.
 *
 * What distinguishes THIS lane: it has no credential exchange. This one page
 * collects `{email, apiToken, site}` and POSTs directly to `/auth/jira/link`,
 * which validates-then-links synchronously (closer to the Local provider's
 * non-OAuth create than to GitHub's picker). Precedent: the GitHub Projects
 * board-picker form above — same `login-container` shell, same
 * POST-a-form-to-the-link-route shape.
 *
 * The target workspace rides as a HIDDEN `workspace` field rather than
 * session-carried `mode`/`workspaceUrlKey` state: there is no OAuth redirect
 * round-trip to carry it across, so the simpler form field suffices
 * (server.js's add-provider branch, LIN-1885 beat 4, is what points the GET
 * route here with `?workspace=<urlKey>`).
 *
 * This form is add-source only, and the REASON has now been got wrong twice,
 * so it is spelled out against the source rather than asserted.
 *
 * It is NOT "there is no top-level 'Continue with Jira' entry point" — false
 * since LIN-1890, which added exactly that (`landing-cta-jira` in
 * lib/components/landing-hero.js and `nav-login-jira` in the signed-out previews' band (`renderPreviewSignIn`), both from
 * `entryCta.href` = `/auth/jira/oauth?mode=new`).
 *
 * It is NOT "an API token authenticates a workspace binding, not a human, so
 * it cannot establish a login" either — which is what LIN-2302's first pass
 * put here, inherited verbatim from CLAUDE.md. Also false: `POST
 * /auth/jira/link` validates via `GET /rest/api/3/myself` and then calls
 * `establishAccount(..., 'jira', myself.accountId, ...)` — the SAME durable
 * identity function the OAuth path uses, and its own comment reads "keyed on
 * the human's Jira accountId". Jira-by-token is an identity provider here.
 *
 * The actual reason is a flow decision, not a property of API tokens: the
 * Basic lane has no `mode: 'new'` bootstrap. `GET /auth/jira` 400s without a
 * resolvable `?workspace=` (routes/jira-auth.js), so there is no way to reach
 * this form except from an existing workspace. The OAuth lane grew that
 * bootstrap in LIN-1890; this one did not.
 *
 * @param {{workspaceUrlKey: string, error?: string}} options
 * @returns {string} Full HTML document
 */
export function renderJiraLinkForm({ workspaceUrlKey, error } = {}) {
  const errorHtml = error
    ? `<p class="error-message" data-testid="jira-link-error">${escapeHtml(error)}</p>`
    : ''

  const body = `<form action="/auth/jira/link" method="POST" class="github-repo-form" data-testid="jira-link-form">
      <input type="hidden" name="workspace" value="${escapeHtml(workspaceUrlKey || '')}">
      <label class="field-label" for="jira-link-site">Jira site</label>
      <input type="url" name="site" id="jira-link-site" class="login-input" placeholder="https://yourteam.atlassian.net" data-testid="jira-link-site" required>
      <label class="field-label" for="jira-link-email">Email</label>
      <input type="email" name="email" id="jira-link-email" class="login-input" placeholder="you@example.com" data-testid="jira-link-email" required>
      <label class="field-label" for="jira-link-token">API token</label>
      <input type="password" name="apiToken" id="jira-link-token" class="login-input" data-testid="jira-link-token" required>
      <p class="field-hint">Create an API token at <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener">id.atlassian.com</a>.</p>
      <button type="submit" class="login-button" data-testid="jira-link-submit">Connect Jira</button>
    </form>`

  return renderPublicFrame({
    title: 'Connect Jira',
    stylesheets: ['/style.css'],
    content: `<div class="login-container" data-testid="jira-link-page">
    <p>Enter your Jira Cloud site and an API token. The token carries the full access your own Jira account has. Harbour uses it to read your issues and to change them — creating issues, updating an issue, posting a comment, and adding or removing labels.</p>
    ${errorHtml}
    ${body}
  </div>`
  })
}

/**
 * Render the Jira OAuth site picker (LIN-1887 Step 4) — structurally the twin of
 * {@link renderGitHubRepoSelectPage}: same `login-container` shell, same
 * POST-a-form-to-the-link-route shape.
 *
 * The form submits only the chosen `cloudId`. The server resolves it against the
 * `sites` list it stashed in `req.session.jiraPending`, so a client can never
 * assert a site the grant does not actually reach. Note the deliberate
 * difference from GitHub's picker: no credential is pending here — the token
 * exchange already happened in the callback and the rotating refresh token is
 * already in the durable store, because Atlassian's code exchange is single-use
 * and cannot be deferred until after the pick.
 *
 * Never rendered when the grant reaches exactly one site — the common case skips
 * the picker (and the pending state) entirely.
 *
 * @param {Array<{cloudId: string, url: string, name: string}>} sites
 * @returns {string} Full HTML document
 */
export function renderJiraSiteSelectPage(sites = []) {
  const body = sites.length === 0
    ? `<p class="error-message" data-testid="jira-site-empty">Your Atlassian account has no Jira sites this app can access.</p>
    <a href="/" class="login-button">Go to homepage</a>`
    : `<form action="/auth/jira/oauth/link" method="POST" class="github-repo-form" data-testid="jira-site-form">
      <label class="field-label" for="jira-site-select">Jira site</label>
      <select name="cloudId" id="jira-site-select" class="github-repo-select" data-testid="jira-site-select" required>
        ${sites.map(s => `<option value="${escapeHtml(s.cloudId)}">${escapeHtml(s.name)} (${escapeHtml(s.url)})</option>`).join('\n        ')}
      </select>
      <button type="submit" class="login-button" data-testid="jira-site-submit">Connect site</button>
    </form>`

  return renderPublicFrame({
    title: 'Choose a Jira site',
    stylesheets: ['/style.css'],
    content: `<div class="login-container" data-testid="jira-site-select-page">
    <p>Pick the Jira Cloud site whose issues to connect.</p>
    ${body}
  </div>`
  })
}

/**
 * Render the confirmed-merge offer page (LIN-2233, L2.2 of the LIN-2231
 * design). Reached instead of the dead-end "Account Conflict" 409 when the
 * arriving identity already belongs to a different, pre-existing account AND
 * the canonical account's own proof-of-control is fresh (amendment A1) —
 * `POST /auth/merge/confirm` writes the merge; `POST /auth/merge/decline`
 * leaves both accounts untouched (byte-identical to today). Deliberately does
 * NOT disclose anything about the other account beyond the fact that a
 * conflict exists (matches today's 409 copy's existing privacy discipline).
 * The decline button carries `.login-button-secondary` (LIN-2400) — the same
 * chromeless-outline differentiated-secondary hook as `.login-button-github`
 * — so the safe decline never reads as visually identical to the irreversible
 * merge action.
 *
 * LIN-2496 asked why this page has no `.error-home-link` when its sibling
 * `renderMergeReauthRequiredPage` does, and which side the flow should
 * standardize on. **Decision: the asymmetry is correct and stays.** It is
 * load-bearing, not drift, and the reason is session state rather than taste:
 *
 *   - The reauth page sets NO `pendingMerge` — `lib/account-conflict.js`
 *     returns from its stale-auth arm BEFORE the assignment. Its only
 *     affordance is "Sign in again", so without a home link a user who does
 *     not want to re-auth has no exit at all. The link is necessary there.
 *   - THIS page has `pendingMerge` set, and its decline button is the exit
 *     that cleans up: `POST /auth/merge/decline` deletes `pendingMerge` and
 *     redirects to `/` (`routes/account-merge.js:53`). So "go home safely"
 *     already exists here — it is just labelled for the decision being made.
 *
 * Adding a bare `<a href="/">` would therefore be a THIRD exit that leaves the
 * offer stranded in the session while the other two clear it. Not a security
 * hole — `POST /auth/merge/confirm` re-gates on both `isFreshlyAuthenticated`
 * and `pending.createdAt` being inside the window, and clears on failure — but
 * strictly worse than declining, and it would make the page's exits disagree
 * about what they do to session state. Do not "fix" the inconsistency by
 * adding one.
 *
 * @returns {string} Full HTML document
 */
export function renderMergeConfirmPage({ identityLabel }) {
  const body = `<form action="/auth/merge/confirm" method="POST" class="github-repo-form" data-testid="merge-confirm-form">
      <button type="submit" class="login-button" data-testid="merge-confirm-submit">Yes, merge these accounts</button>
    </form>
    <form action="/auth/merge/decline" method="POST" class="github-repo-form" data-testid="merge-decline-form">
      <button type="submit" class="login-button login-button-secondary" data-testid="merge-decline-submit">No, keep them separate</button>
    </form>`

  return renderPublicFrame({
    title: 'Merge these accounts?',
    stylesheets: ['/style.css'],
    content: `<div class="login-container" data-testid="merge-confirm-page">
    <p class="error-message">This ${escapeHtml(identityLabel)} account is already connected to a different Harbour account — which may itself already include other previously-merged identities and data — merge them?</p>
    ${body}
  </div>`
  })
}

/**
 * Render the merge re-auth-required page (LIN-2233, LIN-2231 amendment A1).
 * Reached when the arriving identity already belongs to a different account
 * but the canonical account's own authentication is not fresh — merging on a
 * live-but-stale session plus one fresh login is exactly the proof gap A1
 * closes, so the merge is refused until the canonical side re-proves control.
 *
 * `note` (LIN-1892 S3-1) is an optional extra paragraph for a caller whose
 * consumed proof needs explaining — e.g. the email link-mode conflict, where
 * the magic link is already spent and must be requested again after re-proving.
 * @param {Object} options
 * @param {string} options.identityLabel - the arriving identity's provider label
 * @param {string|null} options.reauthUrl - where "Sign in again" sends the user to re-prove the LIVE account; null/falsy renders honest no-re-proof guidance with no link (LIN-1892 G1)
 * @param {string|null} [options.note] - extra guidance paragraph
 * @returns {string} Full HTML document
 */
export function renderMergeReauthRequiredPage({ identityLabel, reauthUrl, note = null }) {
  // G1 (LIN-1892 S3): a local-only live account has neither a provider sign-in
  // nor an email identity, so there is no working re-proof to offer. Render
  // honest guidance with NO re-proof link rather than a dead-end one. Every
  // other caller passes a real `reauthUrl`, so their page is byte-unchanged.
  const canReproof = !!reauthUrl
  const message = canReproof
    ? `This ${escapeHtml(identityLabel)} account is already connected to a different Harbour account. To merge them, we need to confirm you're recently signed in on BOTH — please sign in again on your current account, then reconnect this one.`
    : `This ${escapeHtml(identityLabel)} account is already connected to a different Harbour account, but this account can't be re-proved here — it has no provider sign-in and no email address we can send a sign-in link to. Sign in with the account that owns this address instead.`
  return renderPublicFrame({
    title: canReproof ? 'Sign in again to confirm' : 'Can\'t confirm this merge here',
    stylesheets: ['/style.css'],
    content: `<div class="error-container" data-testid="merge-reauth-required-page">
    <p class="error-message">${message}</p>
    ${note ? `<p class="error-message" data-testid="merge-reauth-note">${escapeHtml(note)}</p>` : ''}
    ${canReproof ? renderActionControl({ href: reauthUrl, label: 'Sign in again', className: 'login-button' }) : ''}
    <a href="/" class="error-home-link">Go to homepage</a>
  </div>`
  })
}

/**
 * Render the OpenRouter unattended-use consent interstitial (LIN-2412 F1
 * correction). Reached at `GET /auth/openrouter`, BEFORE the PKCE redirect to
 * OpenRouter — the approved plan's §C.4 "real choice", restored after the
 * reviewed implementation made consent an unconditional side effect of
 * connecting with no decline path.
 *
 * This is a choice about DURABLE UNATTENDED-USE CONSENT, not about whether to
 * connect at all: both buttons proceed to `POST /auth/openrouter/begin` and
 * on to the OpenRouter OAuth redirect — connecting to get the key still
 * requires that round trip either way. Declining leaves the account in the
 * same "connected, not consented" state a pre-existing user sees today
 * (retroactive `POST /auth/openrouter/consent` remains available from
 * Settings afterward); only the grant path stashes the pending-consent
 * session flag the callback checks before writing `openRouterDurableConsentAt`.
 *
 * The decline button carries `.login-button-secondary` (LIN-2497) — the same
 * differentiated-secondary hook `renderMergeConfirmPage` uses (LIN-2400,
 * `public/style.css:2047`). Introduced plain in `2392a537` (LIN-2412), after
 * LIN-2400 was filed, so the two choices were pixel-identical apart from label
 * length. Lower consequence than LIN-2400's case — neither branch here is
 * irreversible, and declining still connects the key — so this is presentation
 * hygiene rather than a safety fix; the class is the same either way.
 *
 * Which side gets the secondary treatment is deliberate and asserted on
 * DIRECTION, not mere difference (LIN-2400 review F1): the grant is the filled
 * primary because it is the fuller-capability path the page exists to offer,
 * and the decline is the chromeless outline.
 *
 * @param {Object} [options]
 * @param {string} [options.urlKey] - active workspace, so Cancel returns to ITS settings page rather than home
 * @returns {string} Full HTML document
 */
export function renderOpenRouterConsentPage({ urlKey = null } = {}) {
  const cancelUrl = urlKey ? `/workspace/${encodeURIComponent(urlKey)}/settings/account` : '/'
  const body = `<form action="/auth/openrouter/begin" method="POST" class="github-repo-form" data-testid="openrouter-consent-grant-form">
      <input type="hidden" name="consent" value="granted">
      <button type="submit" class="login-button" data-testid="openrouter-consent-grant-submit">Connect and enable unattended use</button>
    </form>
    <form action="/auth/openrouter/begin" method="POST" class="github-repo-form" data-testid="openrouter-consent-decline-form">
      <input type="hidden" name="consent" value="declined">
      <button type="submit" class="login-button login-button-secondary" data-testid="openrouter-consent-decline-submit">Connect without unattended use</button>
    </form>`

  return renderPublicFrame({
    title: 'Connect OpenRouter',
    stylesheets: ['/style.css'],
    content: `<div class="login-container" data-testid="openrouter-consent-page">
    <p class="error-message" data-testid="openrouter-consent-copy">${escapeHtml(OPENROUTER_CONSENT_BLAST_RADIUS_COPY)}</p>
    ${body}
    <a href="${escapeHtml(cancelUrl)}" class="error-home-link">Cancel</a>
  </div>`
  })
}

/**
 * Render a user-friendly error page
 * @param {string} title - Short error title
 * @param {string} message - User-friendly error message
 * @param {Object} options - Optional settings
 * @param {string} options.action - Link text for the action button
 * @param {string} options.actionUrl - URL for the action button
 * @param {Object} [options.diagnostic] - Optional safe diagnostic ({detail, category, retryable, code, time}); rendered as a small note block
 * @returns {string} Full HTML document
 */
export function renderErrorPage(title, message, options = {}) {
  const { action = 'Go back', actionUrl = '/', diagnostic = null } = options;

  const homeLink = actionUrl !== '/'
    ? `<a href="/" class="error-home-link">Go to homepage</a>`
    : '';

  return renderPublicFrame({
    title: title,
    stylesheets: ['/style.css'],
    content: `<div class="error-container">
    <p class="error-message">${escapeHtml(message)}</p>
    ${renderDiagnosticBlock(diagnostic)}
    ${renderActionControl({ href: actionUrl, label: action, className: 'login-button' })}
    ${homeLink}
  </div>`
  });
}

/**
 * The page a GET to a session-changing path answers (LIN-4682): one form that POSTs back to the same URL, query
 * included, so a link to sign out or to start a sign-in, from this site or any other, changes nothing until the
 * person presses the button. The routes are in lib/post-only-routes.js, the paths in lib/components/post-only.js.
 *
 * @param {Object} opts
 * @param {string} opts.action - the path and query to POST to (same-site; built by the route, never taken whole from the request)
 * @param {string} opts.title - the page's name (the h1 and tab title)
 * @param {string} opts.subtitle - one sentence on what pressing the button does
 * @param {string} opts.button - the button's words
 * @param {string} opts.testid - the button's `data-testid`
 * @returns {string} Full HTML document
 */
export function renderContinuePage({ action, title, subtitle, button, testid }) {
  return renderPublicFrame({
    title,
    subtitle,
    stylesheets: ['/style.css'],
    content: `<div class="login-container" data-testid="continue-page">
    <form method="post" action="${escapeHtml(action)}" class="post-only-form"><button type="submit" class="login-button post-only-button" data-testid="${escapeHtml(testid)}">${escapeHtml(button)}</button></form>
    <a href="/" class="error-home-link">Go to homepage</a>
  </div>`,
  });
}

/**
 * The page for a sign-in door this server has not configured (LIN-3980,
 * outcome 7). A visitor gets a plain sentence and a way back. The names of the
 * unset environment variables go to the server log, never the page, so an
 * unconfigured deployment doesn't advertise its own setup.
 *
 * Used at every such door: Linear, Jira, GitHub and GitHub Projects.
 *
 * LIN-3995 gave it the landing's look; LIN-4567 puts it in the public frame
 * like every page here: the door's sentence is the h1, the lede its subtitle.
 *
 * @param {string} displayName - The door as a visitor knows it, e.g. "Linear".
 * @param {string[]} [missing] - What is unset (logged, not rendered).
 * @param {{ warn: Function }} [log] - Injectable for tests; defaults to console.
 * @returns {string} Full HTML document
 */
export function renderSignInUnavailablePage(displayName, missing = [], log = console) {
  if (missing.length > 0) {
    log.warn(`[sign-in] ${displayName} is not configured; missing: ${missing.join(', ')}`);
  }
  const title = `${displayName} sign-in is not set up`;
  return renderPublicFrame({
    title,
    subtitle: `Signing in with ${displayName} is not available on this Harbour yet. Try another way to sign in, or come back later.`,
    stylesheets: ['/style.css'],
    bodyClass: 'is-landing',
    followSystemTheme: true,
    content: '<div class="login-container"><a href="/" class="login-button">Go back</a></div>',
  });
}

/**
 * The ONE "Workspace Limit Reached" 400 page (LIN-3125 Phase 3). Shared by the
 * credentials-mode GitHub new-container arm (`lib/github-install-flow.js`) and
 * the held `mode=new` picker arm (`routes/held-connection.js`) so the two sites
 * cannot drift in title, message or action.
 * @returns {string} Full HTML document
 */
export const WORKSPACE_LIMIT_TITLE = 'Workspace Limit Reached';
export const WORKSPACE_LIMIT_MESSAGE = 'You have reached the maximum number of connected workspaces. Please remove one before adding another.';
export function renderWorkspaceLimitPage() {
  return renderErrorPage(WORKSPACE_LIMIT_TITLE, WORKSPACE_LIMIT_MESSAGE, { action: 'Go to dashboard', actionUrl: '/' });
}

export const SERVICE_UNAVAILABLE_TITLE = 'Service Unavailable';
export const SERVICE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable. Please try again later.';
/** The ONE 503 page (LIN-3466): delegates to renderErrorPage, not a second writer. */
export function renderServiceUnavailablePage() {
  return renderErrorPage(SERVICE_UNAVAILABLE_TITLE, SERVICE_UNAVAILABLE_MESSAGE);
}

/**
 * LIN-3775: the source-aware 503 page for the data-source failure exits in
 * server.js (`ensureValidToken`, `handleUnauthorizedError`). It says which source
 * failed, the HTTP status when one came back, and a reference that matches the
 * server log, instead of "try again later" where a retry cannot help. Built on
 * `renderErrorPage` (one renderer, no second representation). With no error it
 * is exactly `renderServiceUnavailablePage()`.
 *
 * Nothing upstream-supplied is rendered: the copy is chosen by the kind from
 * `describeSourceFailure`, and the Source/Code rows are the provider display name,
 * the repo/workspace name and the numeric status only.
 *
 * Reconnect is offered ONLY for kind `auth` (the provider rejected the binding's
 * credential). `relink` is `relinkNotice` passed in from server.js so this module
 * does not import refresh-strategy.js. A secondary source's fix is the workspace
 * settings page, matching the LIN-3774 degraded-source notice.
 *
 * @param {*} error - the caught error (falsy ⇒ generic fallback page)
 * @param {Object} workspace
 * @param {Object} [options]
 * @param {string} [options.ref] - reference from `errorReference()`
 * @param {Function} [options.relink] - `relinkNotice`
 * @param {string} [options.time] - ISO timestamp (injected for tests)
 * @returns {string} Full HTML document
 */
export function renderSourceErrorPage(error, workspace, options = {}) {
  if (!error) return renderServiceUnavailablePage()
  const { ref, relink, time = new Date().toISOString() } = options
  const f = describeSourceFailure(error, workspace)
  const name = getProvider(f.providerKey)?.ui?.displayName || f.providerKey
  const source = f.where ? `${name} (${f.where})` : name
  const forWhere = f.where ? ` for ${f.where}` : ''
  const http = f.status ? ` (HTTP ${f.status})` : ''

  let title, message, category = 'upstream', retryable = false
  let action = 'Go back', actionUrl = ''
  switch (f.kind) {
    case 'auth': {
      category = 'auth'
      if (f.isActiveSource && typeof relink === 'function') {
        title = `${name} Needs Reconnecting`
        message = `${name} rejected Harbour's credential${forWhere}${http}. Retrying will not fix this: reconnect ${name} to continue.`
        const notice = relink(workspace)
        action = notice.action
        actionUrl = notice.actionUrl
      } else {
        // LIN-3826: a non-active source has no "reconnect" control in Settings; say what its row really offers,
        // chosen by the same rule as the dashboard notice (sourceNoticeRemedy), so the two surfaces agree.
        title = `${name} Needs Attention`
        const advice = sourceNoticeRemedy(f.providerKey, name, '').kind === 'remove-and-add'
          ? `remove ${name} in Settings and add it again`
          : `make ${name} the active source in Settings, which renews it while it is active`
        message = `${name} rejected Harbour's credential${forWhere}${http}. Retrying will not fix this: ${advice}.`
        action = 'Go to settings'
        actionUrl = settingsAreaUrl(workspace?.urlKey || '', 'sources')
      }
      break
    }
    case 'rate-limited':
      title = `${name} Is Rate-Limiting Harbour`
      message = `${name} is limiting how often Harbour can ask${forWhere}${http}. Your connection is fine and nothing was lost. Wait a few minutes, then reload.`
      retryable = true
      break
    case '5xx':
      title = `${name} Had a Problem`
      message = `${name} returned a server error${forWhere}${http}. Your connection is fine and nothing was lost. Reload in a few minutes; if it keeps happening, check ${name}'s status page.`
      retryable = true
      break
    case 'unreachable':
      title = `Could Not Reach ${name}`
      message = `Harbour could not reach ${name}${forWhere}. The connection closed before a reply arrived, which is usually temporary. Try again in a moment.`
      retryable = true
      break
    case 'renew-unreachable':
      title = `Could Not Reach ${name}`
      message = `Harbour could not renew its access to ${name}${forWhere} because the connection failed. Your connection is kept. Try again in a moment.`
      retryable = true
      break
    case 'renew-failed':
      title = `Could Not Renew ${name} Access`
      message = `Harbour could not renew its access to ${name}${forWhere}${http}. Your connection is kept and nothing was lost. Reload to try again; if it keeps happening, give the reference below to support.`
      break
    default:
      title = 'Something Went Wrong'
      message = `Harbour hit an unexpected error while loading ${source}. Reload to try again; if it keeps happening, give the reference below to support.`
      category = 'internal'
  }

  return renderErrorPage(title, message, {
    action,
    actionUrl: actionUrl || '/',
    diagnostic: {
      source,
      category,
      retryable,
      code: f.status ? `HTTP ${f.status}` : undefined,
      reference: ref,
      time
    }
  })
}

/**
 * The sentence an upstream error page prints, keyed by the `classifyUpstreamError`
 * code that the Reason row also prints. Each sentence must describe the same cause
 * as its Reason line (`classifyUpstreamError`'s `detail`): a 503 or 429 must not be
 * described as a closed connection. Copy follows `renderSourceErrorPage`'s wording
 * for the same causes. The code → sentence map is the only thing that varies here;
 * classification itself stays in `lib/errors.js`.
 */
const UPSTREAM_SENTENCE_BY_CODE = {
  LINEAR_RATE_LIMITED: "Linear is limiting how often Harbour can ask just now. Your connection is fine and nothing was lost. Wait a few minutes, then try again.",
  LINEAR_UPSTREAM_5XX: "Linear returned a server error just now. Your connection is fine and nothing was lost. Try again in a few minutes.",
  LINEAR_UNREACHABLE: "We couldn't reach Linear's API just now — the connection closed before it responded. This is usually temporary; try again in a moment.",
};

/** Fallback for an upstream code with no entry above: it names no specific cause. */
const UPSTREAM_SENTENCE_NEUTRAL = "We couldn't reach Linear's API just now. This is usually temporary; try again in a moment.";

/**
 * Render an error page for a thrown exception on a Linear-backed route.
 *
 * Classifies the error (`classifyUpstreamError`) so a transient upstream blip —
 * the connection to Linear dropping mid-request, the failure mode behind the flat
 * "Could not load your projects" page — reads as a clear "we couldn't reach
 * Linear, this is usually temporary, try again", distinct from an internal bug.
 * Either way it appends a safe diagnostic block (reason · type · code · time) the
 * user can quote, with `time` matching the server-log line.
 *
 * @param {*} error - the caught error
 * @param {Object} [options]
 * @param {string} [options.defaultMessage] - message used when the error is NOT an upstream/network failure
 * @param {string} [options.action] - action button label
 * @param {string} [options.actionUrl] - action button URL
 * @param {string} [options.time] - ISO timestamp (defaults to now); injected for deterministic tests
 * @returns {string} Full HTML document
 */
export function renderUpstreamAwareErrorPage(error, options = {}) {
  const {
    defaultMessage = 'Something went wrong. Please try again.',
    action = 'Try again',
    actionUrl = '/',
    time = new Date().toISOString()
  } = options;

  const classified = classifyUpstreamError(error);

  // An auth failure (Linear rejected the token as unauthenticated — 401/403)
  // can never be fixed by retrying the same URL: the rejected token is reused on
  // every retry, so a bare "Try again" button is a dead end — the "no way out"
  // failure mode. The only real recovery is to drop the session and sign in
  // again, so the action ALWAYS points at /logout here, overriding whatever the
  // caller passed (which would loop straight back into the same auth error).
  if (classified.category === 'auth') {
    return renderErrorPage(
      'Re-authentication Needed',
      'Linear rejected your session as unauthenticated — your sign-in has expired or been revoked. Log out and sign in again to continue.',
      {
        action: 'Log out and sign in again',
        actionUrl: '/logout',
        diagnostic: { ...classified, time }
      }
    );
  }

  const isUpstream = classified.category === 'upstream';
  const title = isUpstream ? 'Trouble Reaching Linear' : 'Something Went Wrong';
  const message = isUpstream
    ? UPSTREAM_SENTENCE_BY_CODE[classified.code] ?? UPSTREAM_SENTENCE_NEUTRAL
    : defaultMessage;

  return renderErrorPage(title, message, {
    action,
    actionUrl,
    diagnostic: { ...classified, time }
  });
}

/**
 * Render the "workspace not found" error page
 * Shows the invalid urlKey and lists available workspaces to switch to.
 * @param {string} urlKey - The invalid URL key that was attempted
 * @param {import('./workspace.js').Workspace[]} workspaces - Array of user's workspaces
 * @returns {string} Full HTML document
 */
export function renderWorkspaceNotFoundPage(urlKey, workspaces = []) {
  const workspaceListHtml = workspaces.length > 0
    ? `<div class="workspace-list">
        <p>Your workspaces:</p>
        <ul>
          ${workspaces.map(ws => `<li><a href="/workspace/${encodeURIComponent(ws.urlKey)}/">${escapeHtml(ws.name)} (${escapeHtml(ws.urlKey)})</a></li>`).join('')}
        </ul>
      </div>`
    : '';

  const addWorkspaceLink = workspaces.length > 0
    ? renderActionControl({ href: '/auth/linear', label: 'Connect a new workspace', className: 'error-home-link' })
    : '';

  return renderPublicFrame({
    title: 'Workspace Not Found',
    stylesheets: ['/style.css'],
    content: `<div class="error-container">
    <p class="error-message">The workspace "${escapeHtml(urlKey)}" was not found in your connected workspaces.</p>
    ${workspaceListHtml}
    <a href="/" class="login-button">Go to homepage</a>
    ${addWorkspaceLink}
    ${renderLocalWorkspaceCta()}
  </div>`
  });
}
