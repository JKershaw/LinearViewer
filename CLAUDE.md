# Harbour

A minimal, CLI-aesthetic web app — a provider-agnostic control plane for AI-augmented
software development. It started as a read-only Linear projects/issues tree viewer and grew
into a cockpit that reads any issue backend, generates grounded prompts, dispatches them to
AI agents, and verifies the work on real evidence.

> **Naming: Harbour vs Harbour OS.** **Harbour** is this product (the cockpit/control plane).
> **Harbour OS** is John's separate in-browser workstation that Harbour can *dispatch* agent
> sessions into (the `local` dispatch target; see `lib/harbour-spawn.js`). They are
> parent/child like Apple/macOS — always write the workstation as **Harbour OS** in full.
> The `local` target name and the `HAR-` eval fixtures (a separate Harbour OS Linear
> workspace used as test data) refer to the workstation, not the product brand — leave them
> as-is.

## Commands

- `npm run env:check` - Verify environment is ready (runs automatically via Claude Code hook)
- `npm install` - Install dependencies
- `npx playwright install` - Install Playwright browsers (first run)
- `npm start` - Start the server (NODE_ENV, PORT from .env; or `npm run dev`)
- `npm test` - All tests (`npm run test:unit`, then Playwright E2E)
- `npm run test:unit` - Unit tests only (`node --test` over `tests/unit/{,workshop/}*.test.js` + `scripts/` tests; locally at half the CPUs, `UNIT_TEST_CONCURRENCY=N` overrides; CI unchanged). Use this, not a bare `node --test` glob
- `npm run test:hermetic` - Run the SAME unit suite under a socket-level watcher and fail if any test opens a non-loopback socket (LIN-1880). CI runs its keyed form in `unit`, the proxy form in `unit-proxy`. See `tests/fixtures/network-guard.js`
- `npm run test:hermetic:proxy` - The same check with `HTTPS_PROXY`/`HTTP_PROXY` set. A connect to the configured proxy endpoint itself counts as an escape (LIN-2992), part of LIN-1880's acceptance. `npm run test:hermetic:keyed` is the same check with dummy `OPENROUTER_API_KEY`/`OPENROUTER_FREE_TIER_KEY` set (LIN-2369, the CI keyed arm); the runner blanks both keys for every unit run, so the result must not change
- `npm run test:ui` - Playwright UI mode
- `npm run secret-scan` - Secret scan of repository source in CI (LIN-2573)
- `npm run scan:public-pages` - Public pages secret scan on schedule (`BASE_PUBLIC_PAGES`, /archive/:n; LIN-2573)

## Code Style

- ES modules (`import`/`export`)
- 2-space indentation
- Single quotes; semicolons
- Source files start with `// SPDX-License-Identifier: AGPL-3.0-or-later` (line 2 under a `#!`; `tests/unit/licence.test.js`)

## Design Principles

- CLI/terminal *character*, not pure monospace (LIN-785 / LIN-782): a typographic split — **mono (JetBrains Mono) for machine facts** (IDs, counts, paths, tree scaffolding), **sans (Inter) for human structure/labels** (headings, prose, controls). Box-drawing (├─ └─ │) stays as subtle structural character. Both faces are self-hosted woff2 under `public/fonts/` (no build step) and head the `--font-structural` / `--font-content` stacks with system fallbacks.
- Light is the default theme; **dark is an opt-in `.theme-dark` hook** applied to `<html>` pre-paint by the shared shell (`lib/components/page.js`) from a persisted preference, chosen in Settings › Account. Themes are pure overrides of the color tokens; the semantic token layer (`--text/--muted/--card/--line/--brand/--amber/--slate` …) and structural tokens stay shared. Default (no class) output is unchanged.
- State indicators: ✓ (done/green), ◐ (in-progress/yellow), ○ (todo/dim)
- Mobile-responsive layout
- Keep it minimal - no frameworks, no build step; page modules import natively, and a shared leaf is imported from `/lib/` by a relative specifier (limits: `docs/areas/front-end-browser.md`)

## E2E Testing Pattern (LIN-215)

E2E specs live in `tests/e2e/` (Playwright) with unit tests in `tests/unit/` (`node --test`). Two test-side seams keep specs maintainable — keep them **separate**. Per-key in-memory test state (what a seed must reset) registers in `lib/key-state-holders.js`, which `resetKey` clears on every seed seam; `tests/unit/key-state-census.test.js` fails on any per-key container it does not list.

- **`tests/fixtures/local-harness.js` — the provider SEEDING seam.** `seedLocalWorkspace(page, seed?, options?)` POSTs to `/test/set-local-session`, seeds the real LocalStore, and establishes a `provider: 'local'` session. It returns `{ urlKey, dashboard }`. Use it whenever a spec needs backing data. Do **not** add selector/session helpers here.
- **`tests/helpers.js` — the SESSION + SELECTOR seam.** Shared `TEST_WORKSPACE_URL_KEY` + `featuresParam()`, `createSession(page, overrides)` (wraps the Linear test-token `/test/set-session` path), the `SELECTORS` stable-selector factory, and thin page objects (`settings`, `dashboard`). Do **not** put provider seeding here.

**Prefer `data-testid` over brittle selectors.** Render files emit `data-testid="<surface>-<element>"` (the frame's rail/band/footer, settings sections/toggles/logout, `render.js` project + issue rows, swipe, swim). In specs, select through `SELECTORS`/page objects (`settings(page).section('account')`, `SELECTORS.nav.place('swim')`) instead of `:has-text()`, CSS classes, or exact `href` values. `tests/e2e/settings.spec.js` is the proof-of-pattern refactor.

**Parallel-aware caller discipline.** A spec's workspace `urlKey` has three consumers (the session endpoint, the `/workspace/${urlKey}/…` URLs, the teardown/seed query params), so drive navigation off the `urlKey` that `createSession`/`seedLocalWorkspace` return, never a literal. Parallel execution (`workers > 1`) is **not** enabled: it needs per-worker server-side `urlKey` isolation (**LIN-625**). Don't raise `workers` in `playwright.config.js` before then; the old flakiness was shared server-side store partition keys, not Playwright contexts.

## Unit Testing Pattern (LIN-2023)

Test servers in `tests/unit` bind `127.0.0.1` explicitly (`app.listen(0, '127.0.0.1')`), never hostless — and are addressed the way they were bound (`http://127.0.0.1:${port}`, never `localhost`). A hostless `listen(0)` binds IPv6 dual-stack and can silently coexist with an unrelated IPv4-only process already holding that port number (LIN-2023) — see `tests/unit/test-server-listen-bind.test.js` for the enforcement. `tests/unit/helpers/fake-dom.js` is the one fake DOM for client tests (the `public/` client scripts): use it, and `tests/unit/helpers/client-world.js` (`loadWorld`) for the vm over it; don't hand-write a `makeContainer` or any other fake DOM — see `tests/unit/fake-dom-census.test.js` for the enforcement.

## Linear API

- `graphql-request` against Linear's GraphQL API
- OAuth token as `Authorization: Bearer {token}`
- One query fetches started projects and all issues

## Key Behaviors

- Unauthenticated users see the landing page (`/`): brand, sign-in, three steps, Archive/Library/Lighthouse links; no tree
- Home's Running and recently moved section shows the in-progress issues across projects, then the last day's recent rows; Up next lists the 5 highest-ranked ready unstarted tasks, one per epic (LIN-4113, ranked by LIN-4139)
- Click issue line → toggle details (description, assignee, dates, labels)
- Click ▼ arrow → collapse/expand children
- Click project header (on /backlog) → collapse entire project
- Click "reset" → restore default collapse state
- Collapse state persisted in localStorage
- 401 errors clear session and redirect to landing page
- Free tier users are bounded by runs per account per UTC day (`FREE_TIER_RUN_LIMIT`, default 10); prompts are unlimited (a global hourly safety net only). Go shows remaining runs and disables itself and the run-step rung at the limit; run gating 429s carry `freeTier.used: true` + `runsUsed`.
- `/kpis` is a public, intentionally unlinked page of instance-wide aggregate stats (Chart.js, 60s server cache). `lib/kpi-stats.js` is the privacy boundary: only counts and app-defined labels, never workspace keys or content

## AI Agent Support

`/llms.txt` guides AI agents navigating the site:
- DOM selectors (`data-id`, `data-status`, `data-section`, `data-parent`)
- Navigation patterns and interactive elements
- Status indicators and their meanings

**Keep llms.txt updated** when modifying DOM structure or data attributes in `render.js`.

## Where the detail lives

- `docs/architecture/source-map.md` — map of the source tree: where each module, page asset, and feature lives, plus file-local invariants (scheduler job roster, prompt-template count, etc.)
- `docs/architecture/prompt-system.md` — the one-path prompt system (a routing call, then code assembles the stage prompt); see `docs/prompt-change-validation.md` for the repeatable validation process
- `docs/architecture/views.md` — the view tiers (first-class / experimental / flagged power-user) and how they're surfaced
- `docs/architecture/auth.md` — Linear OAuth 2.0 and the rest of authentication
- `docs/architecture/configuration.md` — environment variables
- `docs/architecture/dispatch-and-proxy.md` — the Dispatch API and the Workspace API Proxy
- `docs/architecture/experiments.md` — Collective (experimental, LIN-450)
- `docs/architecture/ci.md` — GitHub Actions CI, for AI agents checking status via signed-in `gh`

## Invariants

- One path for every recommendation: the stage selector (`lib/openrouter.js` → `lib/stage-router.js`) picks the stage from the stages' own descriptions, rules written once and facts computed in code, and `generatePrompt()` (`lib/prompt-templates.js`) assembles its prompt; no model writes a prompt, and code settles only the routes `CODE_ROUTES` lists (lib/code-routes.js; the look-first route is Surveys, then scoping); none reads a model's verdict, and a person's comment (read as its finding, `lib/comment-ingest.js`) posted after work started outranks the sequence until a later dispatched run. Prompt-behavior changes land in the stage templates, routing changes in the selector; full detail in `docs/architecture/prompt-system.md`.
- This file must stay ≤110 lines / ≤12,000 bytes (bytes binding); the `docs/architecture/` citations above must resolve to real content, not just to an existing file.
- `ci-success` must be green on a PR before merging (it aggregates the unit, unit-proxy and e2e jobs).
- A PAT-mode session still supports OAuth if OAuth vars are configured; see `docs/architecture/auth.md`.
- Workspace owner = its `role:'owner'` edge (first binder, LIN-1892); read via `getWorkspaceOwnerAccountId`. Not the credential-scope `ownerAccountId`; see `docs/architecture/auth.md`.
- Runner copies (`{ "runner": true }`) are owner-only, carry server-set `take`+`dispatch` grants, live 1h/24h. Any token revokes by lineage. Enqueue (`/dispatch`, `/recommend-and-dispatch`, `/autopilot/kickoff`) requires `dispatch` (LIN-3136); see `docs/proxy-integration.md`.
- The scheduler's registered-job roster and the prompt-template count are hand-written in `docs/architecture/source-map.md`, but checked against source at test time, never trusted as written.
- Email is an **identity type, never a provider** (no `lib/providers/email`): `lib/email-auth.js` + `routes/email-auth.js`. `lib/email-availability.js` is the one availability predicate (never enabled by `NODE_ENV` alone); see `docs/architecture/auth.md`.
- Hand-offs are records (`docs/areas/records.md`): agents ask by `question` record; the answer is a `decision` (option and the person's words) resuming the asker with all three unless stopped (`lib/question-answers.js`); `GET /brief` is the records brief for the caller's run. No ruling is scraped; no model summarises a ticket.
- Prompt size is frozen (`tests/unit/prompt-size-budget.test.js`): a new lesson lands as code or a test first, and prompt text (templates, the stage-router prompt, runner prompt) grows only with its reason recorded beside the ceiling it raises.
