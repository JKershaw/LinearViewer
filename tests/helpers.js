/**
 * Shared E2E session + selector helpers (LIN-215, Track 1).
 *
 * This file is the SESSION + SELECTOR seam. It is deliberately SEPARATE from
 * `tests/fixtures/local-harness.js`, which is the provider SEEDING seam (it
 * builds LocalStore data and establishes a `provider: 'local'` session). Keep
 * the two apart: seed data with the harness, select/interact with these helpers.
 *
 * What lives here:
 *   - `TEST_WORKSPACE_URL_KEY` + `featuresParam()` — the boilerplate constants
 *     and query-string builder that were copy-pasted across specs.
 *   - `createSession(page, overrides)` — wraps `/test/set-session` (the Linear
 *     test-token path) and returns the active workspace urlKey.
 *   - `SELECTORS` — a factory of stable `data-testid` selectors. Prefer these
 *     over `:has-text()`, CSS classes, and exact `href` values (LIN-215). The
 *     matching attributes are emitted by the render files (the frame's rail,
 *     band and footer, settings, render.js project/issue rows, swipe, swim).
 *   - Thin page objects (`settings`, `dashboard`) — proof-of-pattern
 *     wrappers over the selectors for the highest-traffic interactions.
 *
 * Parallel-aware by design (the soft coupling to LIN-625): `createSession`
 * resolves the active urlKey and RETURNS it rather than asking callers to assume
 * a global constant, so when LIN-625 threads a per-worker urlKey through
 * `/test/set-session` server-side, the only change here is computing that key —
 * not rewriting every caller. Until then the default stays `TEST_WORKSPACE_URL_KEY`
 * for back-compat. The same rule callers should follow: drive navigation off the
 * urlKey a session helper hands back, never off a hard-coded literal.
 */

import { expect } from '@playwright/test'

/**
 * Default workspace urlKey for the Linear test-token session path
 * (`/test/set-session`). The local-provider harness uses its own
 * `LOCAL_WORKSPACE_URL_KEY` — import that from `fixtures/local-harness.js`.
 */
export const TEST_WORKSPACE_URL_KEY = 'test-workspace'

/**
 * Build the `&features=<json>` query fragment for `/test/set-session`, matching
 * the per-spec `featuresParam` helpers this replaces. Returns '' for an empty
 * or absent map so it can be concatenated unconditionally.
 *
 * @param {Object} [features] - feature-flag overrides (whitelist-validated server-side)
 * @returns {string}
 */
export function featuresParam(features) {
  if (!features || Object.keys(features).length === 0) return ''
  return `&features=${encodeURIComponent(JSON.stringify(features))}`
}

/**
 * Establish a Linear test-token session via `/test/set-session` and return the
 * active workspace urlKey (parallel-aware: callers should navigate off the
 * returned key, not a literal).
 *
 * @param {import('@playwright/test').Page} page
 * @param {Object} [overrides] - flags forwarded to /test/set-session. Booleans
 *   become presence flags (`?multiWorkspace=true`); a `features` object is
 *   JSON-encoded; everything else is stringified. A `urlKey` override seeds a
 *   per-worker workspace partition (LIN-625 S1, supplied by the `workerUrlKey`
 *   worker fixture once specs are swept); it is forwarded verbatim and echoed
 *   back so callers navigate off the returned key.
 * @returns {Promise<{ urlKey: string }>}
 */
export async function createSession(page, overrides = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(overrides)) {
    // LIN-3849: `runnerKey` is tri-state (omitted leaves the stores alone, true mints
    // a live runner key for the owner, false clears every key), so false is sent.
    if (key === 'runnerKey') { if (value != null) params.set('runnerKey', value ? '1' : '0'); continue }
    if (key === 'features' || value == null || value === false) continue
    params.set(key, value === true ? 'true' : String(value))
  }
  if (overrides.features) params.set('features', JSON.stringify(overrides.features))
  const qs = params.toString()
  await page.goto(`/test/set-session${qs ? `?${qs}` : ''}`)
  return { urlKey: overrides.urlKey || TEST_WORKSPACE_URL_KEY }
}

/**
 * Stable `data-testid` selector factory. Use over CSS-class / text / href
 * selectors for the migrated surfaces.
 */
export const SELECTORS = {
  /** Observation (LIN-3983 PR 2, LIN-4553): the view tabs (Runs, Questions), the workspace scope, the waiting line and the Questions tab's rows. */
  observation: {
    tab: (key) => `[data-testid="obs-tab-${key}"]`,
    scope: (key) => `[data-testid="obs-scope-${key}"]`,
    waiting: '[data-testid="obs-waiting"]',
    // LIN-4553: the waiting line's two links, "N questions waiting →" (to the Questions tab) and "N runs waiting →".
    waitingQuestions: '[data-testid="obs-waiting-questions"]',
    waitingRuns: '[data-testid="obs-waiting-runs"]',
    /** LIN-4555: a Runs card's "Show run detail" control (public/observation.js renderDisclosure). */
    runDetail: '[data-testid="obs-session-disclosure"]',
    sessionViews: '[data-testid="obs-session-views"]',
    rulingsSection: '[data-testid="obs-rulings-section"]',
    // LIN-4541: a ruling row is an open question record (the old decision row, its controls and the bulk bar retired).
    ruling: {
      row: '[data-testid="ruling-question-row"]',
      ws: '[data-testid="obs-ruling-ws"]',
    },
  },
  /** The run page's pinned question cards (LIN-4532) and Flight Companion's fold of them (LIN-3361, LIN-4553). */
  runPage: {
    page: '[data-testid="session-page"]',
    questions: '[data-testid="session-question-records"]',
    /** LIN-4555: a step's head, which opens its transcript (lib/render-run-steps.js). */
    runToggle: '[data-testid="session-run-toggle"]',
  },
  flightCompanion: {
    decisionsFold: '[data-testid="fc-decisions-fold"]',
    decisionsSummary: '[data-testid="fc-decisions-fold"] > summary',
    /** LIN-4555: the fold's "open the Questions tab" link. */
    decisionsLink: '[data-testid="fc-decisions-rulings-link"]',
    question: '[data-testid="fc-question"]',
  },
  // LIN-4562: the frame (lib/components/frame.js). LIN-4568 deleted the old bar's keys (`nav.view`, the `footer` group and
  // their page objects) with the bar and the old footer.
  nav: {
    skip: '[data-testid="frame-skip"]',
    rail: '[data-testid="frame-rail"]',
    /** A rail item by its place key (lib/places.js): 'home', 'connect', 'settings' … */
    place: (key) => `[data-testid="frame-rail"] [data-testid="rail-place-${key}"]`,
    railItems: '[data-testid="frame-rail"] .frame-rail__item',
    railMarked: '[data-testid="frame-rail"] .frame-rail__item[aria-current]',
    /** LIN-4697: the rail's Set up group (an owner with no way to run) and its links, by Settings area id. */
    railSetup: '[data-testid="frame-rail"] [data-testid="rail-setup"]',
    railSetupLink: (area) => `[data-testid="frame-rail"] [data-testid="rail-setup-${area}"]`,
    railSearch: '[data-testid="rail-search-input"]',
    railQuestions: '[data-testid="rail-questions"]',
    railQueued: '[data-testid="rail-queued"]',
    /** The quiet AI status at the rail's foot (it left the old footer, LIN-4562); its test id kept its old name. */
    aiStatus: '[data-testid="frame-rail"] [data-testid="footer-ai-status"]',
    workspaceToggle: '[data-testid="rail-workspace-toggle"]',
    /** LIN-4563: the workspace's name on the rail's workspace button (the button also reads "Workspace"). */
    workspaceName: '[data-testid="rail-workspace-toggle"] .frame-workspace__name',
    workspaceMenu: '[data-testid="rail-workspace-menu"]',
    band: '[data-testid="frame-band"]',
    bandMenu: '[data-testid="frame-band-menu"]',
    bandName: '[data-testid="frame-band-name"]',
    bandQuestions: '[data-testid="band-questions"]',
    bandSearch: '[data-testid="frame-band-search"]',
    scrim: '[data-testid="frame-scrim"]',
    main: '[data-testid="frame-main"]',
    /** LIN-4563: the page's one h1, its name (a task page's is the task's title). */
    heading: '[data-testid="frame-main"] h1',
    /** LIN-4565: the line under the h1 (the pages' own per-page subtitle hooks retired with the move onto the frame). */
    subtitle: '[data-testid="frame-main"] .page-header__subtitle',
    back: '[data-testid="frame-back"]',
    footer: '[data-testid="frame-footer"]',
    /** LIN-4567: a footer link by its key: library | templates | privacy | terms | source (lib/components/frame.js). */
    footerLink: (key) => `[data-testid="frame-footer-${key}"]`,
    filters: '[data-testid="frame-filters"]',
    /** LIN-4567: the public frame's band (no rail): the wordmark, the way back, and Sign in or the way to the viewer's Home. */
    publicBand: '[data-testid="frame-public-band"]',
    publicBrand: '[data-testid="frame-public-band"] [data-testid="rail-brand"]',
    signIn: '[data-testid="frame-sign-in"]',
    openWorkspace: '[data-testid="frame-open-workspace"]',
    /** LIN-4672: the signed-in band's Sign out, on every page the public frame draws (the error pages among them). */
    signOut: '[data-testid="frame-sign-out"]',
  },
  /** LIN-4562: the search page (lib/render-search.js). */
  search: {
    form: '[data-testid="search-page-form"]',
    input: '[data-testid="search-page-input"]',
    result: '[data-testid="search-result"]',
    resultFor: (identifier) => `[data-testid="search-result"][data-identifier="${identifier}"]`,
  },
  settings: {
    /** Settings group by slug (LIN-3846 kept the survivors; LIN-3855 retired ai-model and dispatch-defaults): account | providers | dispatch-presets | ai-usage | workspace-features | experimental | workflow. */
    section: (name) => `[data-testid="settings-section-${name}"]`,
    /** An area's page frame (LIN-3846): sources | models | running | agent-access | health | change-log | features | account. */
    area: (id) => `[data-testid="settings-area-${id}"]`,
    /** A sidebar row, and its state word. */
    navRow: (id) => `[data-testid="settings-nav-${id}"]`,
    navState: (id) => `[data-testid="settings-state-${id}"]`,
    /** Feature-toggle line by feature key, e.g. 'dispatch', 'roadmap'. */
    toggle: (key) => `[data-testid="settings-toggle-${key}"]`,
    logout: '[data-testid="settings-logout"]',
    /** Settings › Models (LIN-3952): a job's row by id, the pending bar that stays in view while anything is staged, and its Save. */
    modelsJob: (id) => `[data-testid="models-job-${id}"]`,
    modelsBar: '[data-testid="models-bar"]',
    modelsSave: '[data-testid="models-save"]',
    /** Every switch row (LIN-3888); filter by `hasText` for one by its label. */
    switchRows: '[data-testid^="settings-toggle-"]',
    /** A feature switch's button: the row's form submit (LIN-3888, the `toggleFeature` precedent). Its text is `● on` / `○ off`, its state `aria-checked`. */
    switch: (key) => `[data-testid="settings-toggle-${key}"] button[type="submit"]`,
    /** Every group heading that carries a title test id; filter by `hasText` for one by its words. */
    groupTitles: '[data-testid^="settings-section-"][data-testid$="-title"]',
    /** One group's heading, by its section slug (LIN-3888). */
    groupTitle: (name) => `[data-testid="settings-section-${name}-title"]`,
    /** Every group's frame (LIN-3888): the section slug prefix. */
    sections: '[data-testid^="settings-section-"]',
    /** The page frame beside the list, on a phone and on desktop (LIN-3888). */
    pane: '[data-testid="settings-pane"]',
    /** A sidebar state's dot, by area (LIN-3888). */
    dot: (area) => `[data-testid="settings-dot-${area}"]`,
    /** Account's OpenRouter row: the status word, and its connect and disconnect controls (LIN-3888). */
    openRouterStatus: '[data-testid="settings-openrouter-status"]',
    openRouterConnect: '[data-testid="settings-openrouter-connect"]',
    openRouterDisconnect: '[data-testid="settings-openrouter-disconnect"]',
    /** An experimental view's link on Settings › Features, by flag key (LIN-3888): `settings-open-{key}`. */
    openLink: (key) => `[data-testid="settings-open-${key}"]`,
    /** The active source's marker on a binding row (LIN-3888). */
    providerActive: '[data-testid="settings-provider-active"]',
    /** LIN-4566: the "Remove this workspace" ask on Settings › Sources (its Confirm `-confirm`, Cancel `-cancel`). */
    removeWorkspace: '[data-testid="settings-workspace-remove"]',
    /** A key row in Settings › Agent access (LIN-3888): its test id is `settings-key-{source}`. Absent from the Proxy and Dispatch pages. */
    keyRows: '[data-testid^="settings-key-"]',
    /** LIN-4698: Settings › Taking work lists the keys that take work by way, apart from agent keys. */
    dispatcherKeys: '[data-testid="settings-dispatcher-key"]',
    runnerKeys: '[data-testid="settings-runner-key"]',
    /** The new Proxy key's name input (LIN-3888). */
    newKeyLabel: '[data-testid="settings-newkey-label"]',
  },
  /** A Dispatch page section by its name: send-prompt | halt | queue | tokens | guide | history (LIN-3888). */
  dispatchSection: (name) => `[data-testid="dispatch-section-${name}"]`,
  /** A project card by name (replaces `.project:has-text(name)`). */
  project: (name) => `[data-testid="project"][data-project-name="${name}"]`,
  /** LIN-4120: Home's one link to the backlog page, in the place the Projects region held. */
  homeBacklogLink: '[data-testid="home-backlog-link"]',
  /** LIN-4119: a project's one control line (its Up next and Backlog folds and its done count), on Home and /backlog. */
  projectControls: (name) => `[data-testid="project"][data-project-name="${name}"] [data-testid="project-controls"]`,
  /** LIN-4119: a project's Add task link, in its header beside the arrow and name (inline create; external providers use data-action). */
  projectAddTask: (name) => `[data-testid="project"][data-project-name="${name}"] [data-testid="project-header"] [data-testid="create-task"]`,
  /** LIN-4119: the backlog page (/workspace/:urlKey/backlog) is the project sections alone: no Running region. */
  backlogPage: {
    projects: '[role="region"][aria-label="Projects"]',
    running: '[data-testid="running-section"]',
  },
  /**
   * LIN-4113: Home's desk. `running` is "Running and recently moved" (the Running view, then the recent block); `recent`
   * is the block under it labelled "In the last day", with its "show N more" fold; `upNext` is the Up next section, whose
   * rows are `data-section="home-up-next"` (their own kind, so openedTask.parentLine never matches them).
   */
  homeDesk: {
    running: '[data-testid="running-section"]',
    runningHeader: '[data-testid="running-header"]',
    runningItems: '[data-testid="running-items"]',
    recent: '[data-testid="running-recent"]',
    recentLabel: '[data-testid="running-recent-label"]',
    recentItems: '[data-testid="running-recent-items"]',
    recentFold: '[data-testid="home-fold-recent"]',
    upNext: '[data-testid="home-up-next-section"]',
    upNextHeader: '[data-testid="up-next-header"]',
    upNextItems: '[data-testid="up-next-items"]',
    /** The line of one Up next row (the row, not its details wrapper). */
    upNextRow: (identifier) => `[data-testid="home-up-next-section"] [data-testid="issue-line"][data-identifier="${identifier}"]`,
    upNextRows: '[data-testid="home-up-next-section"] [data-testid="issue-line"][data-section="home-up-next"]',
    /** Every row line in the recent block: the drawn rows and the rows the fold brought in. */
    recentLines: '[data-testid="running-recent"] [data-testid="issue-line"]',
    /** One row of the Running view, by identifier. */
    runningRow: (identifier) => `[data-testid="running-section"] [data-testid="issue-line"][data-identifier="${identifier}"]`,
    /** One row of the recent block, by identifier. */
    recentRow: (identifier) => `[data-testid="running-recent"] [data-testid="issue-line"][data-identifier="${identifier}"]`,
  },
  /** LIN-4549: the shared question record card (lib/question-record-card.js), on every surface that draws it. */
  questionCard: {
    card: '[data-testid="question-record-card"]',
    byId: (questionId) => `[data-testid="question-record-card"][data-question-id="${questionId}"]`,
    input: '[data-testid="question-record-card-input"]',
    option: '[data-testid="question-record-card-option"]',
    pressedOption: '[data-testid="question-record-card-option"][aria-pressed="true"]',
    /** The card's own task line (LIN-4549): the identifier (mono, linked where the host gives a link), then the title. */
    task: '[data-testid="question-record-card-task"]',
    taskId: '[data-testid="question-record-card-task-id"]',
    taskTitle: '[data-testid="question-record-card-task-title"]',
    /** LIN-4551: the card's face: the one-line lead, the full ask in a closed fold, the recommended label and the controls. */
    lead: '[data-testid="question-record-card-question"]',
    ask: '[data-testid="question-record-card-ask"]',
    askSummary: '[data-testid="question-record-card-ask"] > summary',
    askBody: '[data-testid="question-record-card-ask-body"]',
    options: '[data-testid="question-record-card-options"]',
    recommended: '[data-testid="question-record-card-recommended"]',
    answer: '[data-testid="question-record-card-answer"]',
    dismiss: '[data-testid="question-record-card-dismiss"]',
    feedback: '[data-testid="question-record-card-feedback"]',
    readonly: '[data-testid="question-record-card-readonly"]',
  },
  /** LIN-4549: Home's Waiting on you section and its question wrappers (`.waiting-question`, one per open question). */
  waitingOnYou: {
    section: '[data-testid="waiting-on-you"]',
    header: '[data-testid="waiting-header"]',
    question: '[data-testid="waiting-question"]',
    /** LIN-4552: "Notes for you", the open findings to the owner under the questions, and each note line's parts. */
    notes: '[data-testid="waiting-notes"]',
    note: '[data-testid="waiting-note"]',
    noteByRecord: (recordId) => `[data-testid="waiting-note"][data-record-id="${recordId}"]`,
    noteTask: '[data-testid="waiting-note-task"]',
    noteSays: '[data-testid="waiting-note-says"]',
    noteClear: '[data-testid="waiting-note-clear"]',
    /** LIN-4555: a note's "more" fold, holding the whole note. */
    noteFoldSummary: '[data-testid="waiting-note-fold"] > summary',
    notesMore: '[data-testid="waiting-notes-more"]',
  },
  /** LIN-4552: Home's count line and its questions part ("N questions", the needs-you tone). */
  homeCount: {
    line: '[data-testid="in-progress-count"]',
    questions: '[data-testid="in-progress-count"] [data-tone="needs-you"]',
  },
  // LIN-4563: on a page in the frame the count is drawn twice, on Home's rail item and in the phone band; this is the one
  // a desktop reader sees (the rail's). The band's copy is SELECTORS.nav.bandQuestions.
  questionsBadge: '.rulings-badge:not([data-testid="band-questions"]) .rulings-count',
  /** An issue row by id (pairs the testid with the existing data-id hook). */
  issue: (id) => `[data-testid="issue-line"][data-id="${id}"]`,
  /** Workspace KPIs page (LIN-3689): section, card and empty-state test ids. */
  workspaceKpis: {
    section: (name) => `[data-testid="workspace-kpis-section-${name}"]`,
    card: (name) => `[data-testid="workspace-kpis-card-${name}"]`,
    empty: '[data-testid="workspace-kpis-empty"]',
    /** Trend charts (LIN-3711): name is done-per-day | runs-by-kind | cost. */
    chart: (name) => `[data-testid="workspace-kpis-chart-${name}"]`,
    numbers: (name) => `[data-testid="workspace-kpis-numbers-${name}"]`,
    table: (name) => `[data-testid="workspace-kpis-table-${name}"]`,
    /** Card sparkline: dispatches | autopilot-runs | agent-actions. */
    spark: (card) => `[data-testid="workspace-kpis-spark-${card}"]`,
    noscript: '[data-testid="workspace-kpis-noscript"]',
  },
  /** Public /kpis page (LIN-3703): section, card, chart and hidden-row test ids. */
  publicKpis: {
    headline: '[data-testid="kpis-headline"]',
    section: (name) => `[data-testid="kpis-section-${name}"]`,
    card: (name) => `[data-testid="kpis-card-${name}"]`,
    chart: (name) => `[data-testid="kpis-chart-${name}"]`,
    spark: (name) => `[data-testid="kpis-spark-${name}"]`,
    numbers: (name) => `[data-testid="kpis-numbers-${name}"]`,
    /** LIN-3714: the cost-per-finished-task figure, its value and its fold. */
    cost: '[data-testid="kpis-cost"]',
    costValue: '[data-testid="kpis-cost-value"]',
    costNumbers: '[data-testid="kpis-cost-numbers"]',
    hidden: '[data-testid="kpis-hidden"]',
    privacy: '[data-testid="kpis-privacy"]',
  },
  // LIN-4115: Home's halt banner. The mode attribute is `data-halt-banner-mode` (not `data-halt-mode`, which marks the
  // Dispatch halt buttons).
  homeHalt: {
    banner: '[data-testid="home-halt-banner"]',
    bannerPause: '[data-testid="home-halt-banner"][data-halt-banner-mode="pause"]',
    bannerStop: '[data-testid="home-halt-banner"][data-halt-banner-mode="stop"]',
    dispatchLink: '[data-testid="home-halt-dispatch-link"]'
  },
  dispatchHalt: {
    status: '[data-testid="dispatch-halt-status"]',
    disclaimer: '[data-testid="dispatch-halt-disclaimer"]',
    pause: '[data-testid="dispatch-halt-pause"]',
    stop: '[data-testid="dispatch-halt-stop"]',
    resume: '[data-testid="dispatch-halt-resume"]',
  },
  /** Home's opened box (LIN-4010, LIN-4070): the box, its running block, its Run control and the top task's marker. */
  openedTask: {
    box: '.opened-task',
    top: '[data-top-task="1"]',
    /** Home's In Progress line for one task, by its identifier (the line that opens the box). */
    parentLine: (identifier) => `[data-testid="issue-line"][data-section="in-progress"][data-identifier="${identifier}"]`,
    running: '[data-testid="opened-task-running"]',
    runningTitle: '.opened-task-running-title',
    step: '[data-testid="opened-task-step"]',
    go: '[data-testid="opened-task-go"]',
  },
  /**
   * Home's run control and its Change panel (LIN-3833, LIN-3962, LIN-3987). `panel` is the shared decision panel the
   * server renders; `sample(…)` are the /styleguide's two decision samples, which carry their own test ids.
   */
  runControl: {
    change: '[data-testid="run-change"]',
    changePanel: '[data-testid="run-change-panel"]',
    changeClose: '[data-testid="run-change-x"]',
    panel: '[data-testid="run-decision-panel"]',
    numbers: '[data-testid="run-numbers"]',
    harness: '[data-testid="run-harness"]',
    model: '[data-testid="run-model"]',
    effort: '[data-testid="run-effort"]',
    effortRow: '[data-decision-effort]',
    runsOn: '[data-testid="run-on-what"]',
    willUse: '[data-testid="run-will-use"]',
    use: '[data-testid="run-use"]',
    reset: '[data-testid="run-reset"]',
    target: (name) => `[data-testid="run-target-${name}"]`,
    suggestion: (id) => `[data-decision-pick="${id}"]`,
    suggestionsMarked: '[data-decision-pick][aria-pressed="true"]',
    reason: '.decision-panel-reason',
    price: '.decision-panel-price',
    sample: (name) => `[data-testid="sg-decision-${name}"]`,
    sampleFrame: '.sg-decision-sample',
    /** LIN-4106: the drawer's heading, and its house-page links (Settings › Models, Dispatch ›). */
    changeHeading: '[data-testid="run-change-heading"]',
    dispatchLink: '[data-testid="run-dispatch-link"]',
    settingsModelsLink: '.opened-task-settings-link[href$="/settings/models"]',
    defaultCard: '[data-testid="run-default"]',
  },
  /** LIN-4106: the task page's state line, its answer, the ruling card and the run block, in DOM order. */
  taskPage: {
    answer: '[data-testid="task-page-answer"]',
    pill: '[data-testid="task-page-status-pill"]',
    sentence: '[data-testid="task-page-sentence"]',
    question: '[data-testid="task-page-question"]',
    run: '[data-testid="task-page-run"]',
    runControl: '[data-testid="task-page-run-control"]',
    stages: '[data-testid="task-page-track-mount"]',
    details: '[data-testid="task-page-details"]',
    detailState: '[data-testid="task-page-detail-state"]',
    /** The run block's own parts, drawn by the shared run control: "Runs on" and "Another step". */
    runsOn: '[data-testid="run-on-what"]',
    another: '[data-testid="run-another"]',
    harbourLabel: '[data-testid="task-page-harbour-label"]',
  },
  /**
   * LIN-4554: the task page's Records section. A line reads in plain words (state, who, a <time>); the write tools sit in closed
   * folds: one "Add a record" fold after the list, one "End" fold on each open record, for the owner and an acting member only.
   */
  taskRecords: {
    section: '[data-testid="task-records"]',
    line: '[data-testid="task-record"]',
    byId: (recordId) => `[data-testid="task-record"][data-record-id="${recordId}"]`,
    state: '[data-testid="task-record-state"]',
    by: '[data-testid="task-record-by"]',
    to: '[data-testid="task-record-to"]',
    time: '[data-testid="task-record-time"]',
    addTools: '[data-testid="task-records-tools"]',
    recordTools: '[data-testid="task-record-tools"]',
    endState: '[data-testid="task-record-end-state"]',
    endReason: '[data-testid="task-record-end-reason"]',
    endInto: '[data-testid="task-record-end-into"]',
    endSubmit: '[data-testid="task-record-end-submit"]',
    refused: '[data-testid="task-records-refused"]',
  },
  /** LIN-4106: Home's opened task has the same state line: one pill and one sentence, and the All-runs button. */
  homeTaskStatus: {
    line: '[data-testid="home-task-status"]',
    pill: '[data-testid="home-task-status-pill"]',
    sentence: '[data-testid="home-task-sentence"]',
    allRuns: '[data-testid="opened-task-all"]',
    lastLine: '[data-testid="opened-task-last"]',
  },
}

/**
 * LIN-3715: assert a page has no horizontal overflow that `overflow-x: clip`
 * would hide. html and body are `overflow-x: clip` site-wide (public/style.css,
 * LIN-1068), so `document.documentElement.scrollWidth - clientWidth` reads 0
 * whatever the page does (same trap as LIN-2830, LIN-3710) — never use it as a
 * witness. This measures rendered geometry instead:
 *   - `body.scrollWidth <= body.clientWidth` (body still reports its content width);
 *   - no element sits past the viewport's right edge unless an ancestor below
 *     body scrolls or clips it (a contained box is allowed to be wide inside);
 *   - `boxes`: each matching element has `scrollWidth <= clientWidth`;
 *   - `wrapSel` + `wraps`: each matching wrapper exists and scrolls
 *     (`overflow-x: auto`), which is what keeps a wide table inside its box.
 */
export async function expectNoClippedOverflow(page, { boxes = '', wrapSel = '', wraps = false } = {}) {
  const m = await page.evaluate(({ boxes, wrapSel }) => {
    const vw = document.documentElement.clientWidth;
    const contains = el => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return true;
      }
      return false;
    };
    return {
      body: document.body.scrollWidth - document.body.clientWidth,
      spill: [...document.body.querySelectorAll('*')]
        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > vw + 1 && !contains(el); })
        .map(el => `${el.dataset.testid || el.id || el.tagName.toLowerCase() + '.' + el.className}@${Math.round(el.getBoundingClientRect().right)}>${vw}`),
      boxes: boxes ? [...document.querySelectorAll(boxes)]
        .map(el => ({ id: el.dataset.testid, over: el.scrollWidth - el.clientWidth }))
        .filter(b => b.over > 0) : [],
      wraps: wrapSel ? [...document.querySelectorAll(wrapSel)].map(el => getComputedStyle(el).overflowX) : [],
    };
  }, { boxes, wrapSel });
  expect(m.body, 'body is wider than its box').toBeLessThanOrEqual(0);
  expect(m.spill, 'elements spill past the viewport').toEqual([]);
  expect(m.boxes).toEqual([]);
  if (wraps) {
    expect(m.wraps.length).toBeGreaterThan(0);
    for (const overflowX of m.wraps) expect(overflowX).toBe('auto');
  }
}

/**
 * Workspace Halt (LIN-2994 Surface 4 / LIN-3026) page object.
 * @param {import('@playwright/test').Page} page
 */
export function dispatchHalt(page) {
  return {
    status: () => page.locator(SELECTORS.dispatchHalt.status),
    disclaimer: () => page.locator(SELECTORS.dispatchHalt.disclaimer),
    pause: () => page.locator(SELECTORS.dispatchHalt.pause),
    stop: () => page.locator(SELECTORS.dispatchHalt.stop),
    resume: () => page.locator(SELECTORS.dispatchHalt.resume),
  }
}

/**
 * Workspace KPIs page object (LIN-3689).
 * @param {import('@playwright/test').Page} page
 */
export function workspaceKpis(page) {
  return {
    section: (name) => page.locator(SELECTORS.workspaceKpis.section(name)),
    card: (name) => page.locator(SELECTORS.workspaceKpis.card(name)),
    empty: () => page.locator(SELECTORS.workspaceKpis.empty),
    /** Text of a card's windowed value, e.g. value('dispatches', '30d'). */
    value: (card, window) => page.locator(`[data-testid="workspace-kpis-value-${card}-${window}"]`),
    kindRows: () => page.locator('[data-testid="workspace-kpis-kind-row"]'),
    chart: (name) => page.locator(SELECTORS.workspaceKpis.chart(name)),
    numbers: (name) => page.locator(SELECTORS.workspaceKpis.numbers(name)),
    table: (name) => page.locator(SELECTORS.workspaceKpis.table(name)),
    spark: (card) => page.locator(SELECTORS.workspaceKpis.spark(card)),
  }
}

/**
 * Settings page object — selectors plus the common toggle interaction.
 * @param {import('@playwright/test').Page} page
 */
export function settings(page) {
  return {
    section: (name) => page.locator(SELECTORS.settings.section(name)),
    toggle: (key) => page.locator(SELECTORS.settings.toggle(key)),
    logout: () => page.locator(SELECTORS.settings.logout),
    area: (id) => page.locator(SELECTORS.settings.area(id)),
    navRow: (id) => page.locator(SELECTORS.settings.navRow(id)),
    navState: (id) => page.locator(SELECTORS.settings.navState(id)),
    /** Open one area's page (LIN-3846): Settings is a page per area. */
    gotoArea: (urlKey, id) => page.goto(`/workspace/${urlKey}/settings/${id}`),
    /** Submit a feature toggle's form (flips it on the server, page reloads). */
    toggleFeature: (key) =>
      page.locator(`${SELECTORS.settings.toggle(key)} button[type="submit"]`).click(),
  }
}

/**
 * Dashboard page object — project lookup without `:has-text()`.
 * @param {import('@playwright/test').Page} page
 */
/**
 * LIN-3890: a key row opens in place, and Revoke is an ask with its own Confirm
 * (script transport, the existing DELETE route). Opens the row if it is closed,
 * then Revoke, then Confirm. The row's locator is the `settings-key-*` element.
 */
export async function revokeKeyInPlace(row) {
  if (!(await row.evaluate((el) => el.open))) await row.locator(':scope > summary').click()
  await row.getByTestId('settings-key-revoke').locator(':scope > summary').click()
  await row.getByTestId('settings-key-revoke-confirm').click()
}

/**
 * LIN-4698: make a Simple Dispatcher key the way an owner does, in Settings › Taking work (open "New Simple
 * Dispatcher key", name it, "Make the key"), and return the key it shows once. `label` undefined keeps the
 * form's default name ("Simple Dispatcher"). Leaves the page on the area with the key shown.
 */
export async function makeDispatcherKey(page, urlKey, label) {
  await page.goto(`/workspace/${urlKey}/settings/taking-work`)
  await page.getByTestId('settings-dispatcher-new').locator(':scope > summary').click()
  if (label !== undefined) await page.getByTestId('settings-dispatcher-label').fill(label)
  await page.getByTestId('settings-dispatcher-submit').click()
  const token = page.getByTestId('settings-dispatcher-token')
  await token.waitFor({ state: 'visible' })
  return (await token.textContent()).trim()
}

export function dashboard(page) {
  return {
    getProject: (name) => page.locator(SELECTORS.project(name)),
    getIssue: (id) => page.locator(SELECTORS.issue(id)),
  }
}
