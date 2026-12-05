# Harbour — Executive Summary & Technical Analysis

## What It Is

Harbour is a server-rendered web application that presents Linear project management data as a collapsible, CLI-aesthetic tree. It serves two audiences:

1. **Human users** — browse projects and issues in a terminal-styled UI, generate context-rich prompts for AI coding agents, and dispatch those prompts to a queue.
2. **AI agents** — consume dispatched prompts via a polling API, provide feedback, and query Linear through the token-scoped workspace API proxy.

The app runs on Express with no frontend framework or build step. All HTML is generated server-side; the client handles only collapse/expand state (persisted in localStorage) and async actions like prompt fetching and dispatch.

---

## Core Capabilities

### 1. Issue Tree View

Linear projects and issues are fetched via GraphQL and rendered as a nested tree with box-drawing characters. Three sections partition the view:

| Section | Content |
|---------|---------|
| **In Progress** | All in-progress issues across projects, with ancestor context |
| **Recent Activity** | Completed in the last 7 days |
| **Projects** | Full project trees with incomplete/completed partitioning |

Each issue node is expandable: clicking reveals description, metadata (assignee, estimate, due date, labels), and — critically — **prompt action buttons**.

### 2. AI Prompt System (One Path)

This is the system most relevant to the planned follow-on prompts feature.

#### Stage templates (handwritten)

14 deterministic templates defined in `lib/prompt-template-defs.js`, invoked via `lib/prompt-templates.js`:

| Category | Templates | Trigger |
|----------|-----------|---------|
| Pre-work | (label-gated) | Issue has specific label |
| Work-Issue | `blocked`, `bug` | Issue has `blocked`/`bug` label |
| Ready | `plan`, `code-review` | Issue in backlog/unstarted/started state |
| Universal | `look-into`, `triage`, `breakdown`, `research`, `scoping`, `design`, `spike`, `context`, `implementation`, `review` | Always available |

Each template receives rich context from Linear (parent task, siblings, children with status, project info including repo URL, comments) and carries the tracker wording and no review sections (the `linearMcp` and `codeReview*` switches were removed in LIN-3848). Output is a structured prompt with header, context sections, workflow steps, and completion signals.

Formatting helpers in `lib/prompt-formatters.js` produce consistent sections across templates: git workflow instructions, self-review checklists, CI/CD checks, subtask summaries.

#### AI recommendations (routing)

Since LIN-3300 this is the one path for every recommendation: an LLM (via OpenRouter) picks the stage, and that stage's handwritten template assembles the prompt. The LLM receives a **routing prompt** (`lib/stage-router.js`) that encodes numbered rules taken in order, first match decides (`SELECTOR_RULES`): a person's word, landed work, blocked, subtasks, a bug, knowledge (research/spike/scoping), shape (design), plan (plan → plan-review → implementation/breakdown).

The routing prompt (the stage selector) lists every recommendable stage as it describes itself (its purpose, and its `route`: when, when not, what it requires) beside the rules for choosing, so the LLM can select the most appropriate one; it writes no prompt.

**Two-tier context mode** (for parent tasks with subtasks): the routing prompt receives both a parent overview (all subtasks at a glance) and focused context for the recommended next subtask.

**Delivery**: Non-streaming (`/api/recommend/:issueId`) or SSE streaming (`/api/recommend/:issueId/stream`) with a `StreamingSectionParser` that streams the `## Reasoning` section live across chunk splits; the assembled prompt follows as one delta.

#### How this surfaces in the UI

When a user expands an issue, `renderDetails()` in `lib/render.js` produces:

- **Prompt buttons row**: AI suggest + default prompts + custom prompts + "more" overflow
- **Prompt container**: displays the generated prompt with copy, dispatch (cli/web/dash), and proxy toggle actions
- **Recommendation container**: streams the AI reasoning in real time, then the assembled prompt

### 3. Dispatch System (Queue + Consumer Pattern)

Prompts become actionable via a dispatch queue:

```
User generates prompt → Dispatches to queue → Consumer polls → Claims atomically → Processes → Posts feedback
```

**User-facing API** (session auth, workspace-scoped):
- Queue/list/remove items, view history, manage tokens

**Consumer API** (Bearer token auth):
- `GET /api/dispatch/poll` — non-destructive list of available items
- `POST /api/dispatch/take/:itemId` — atomic claim (find-and-delete + archive)
- `POST /api/dispatch/feedback/:itemId` — append-only feedback (ownership-enforced)

**Operator halt** (LIN-2994): `GET/POST/DELETE /api/proxy/dispatch/halt` (proxy token; the
degraded-mode path) and the matching dashboard trio record a pause/stop request that the
poll carries as an optional `halt` key, which the runner honors. Setting or clearing a halt is owner-only (LIN-3409): the proxy verb needs a key the owner made in Settings › Agent access › New key.

Each dispatched item carries: prompt text, prompt name, issue metadata (id, identifier, title, URL), target (cli/web/dash), and optional repo. Items expire after 24 hours; history retained 30 days.

**Token security**: consumer tokens are 32-byte random values; only SHA-256 hashes are stored. Plain text shown once at creation.

### 4. Feature Toggle System

The per-user toggles are stored account-owned (keyed by accountId in `lib/user-preferences.js`), mirrored
into session per-request and synced to MongoDB for cross-device persistence (LIN-1331). The
remaining toggles are the experimental views and the feedback widget (see Settings); the former
`dispatch` and `proxy` rows are gone:

The AI suggest button, the prompt buttons row and the "in Linear" hints are always on; the `aiRecommendations`, `promptButtons`, `linearMcp` and `codeReview*` switches were removed in LIN-3848, and the `dispatch` and `proxy` switches in LIN-3849 (stale saved values are ignored). Run controls (Run and Go, the Dispatch menus and page link, the queue and rulings badges) now show for the workspace owner when the workspace has a live Claude Code runner key or Simple Dispatcher key (`lib/run-controls.js`, set up in Settings › Taking work); key tools (the Proxy page, making keys, +proxy, Autopilot) are always on.

---

## Architecture At a Glance

```
┌─────────────────────────────────────────────────────────────────┐
│                        Express Server                           │
│                                                                 │
│  Routes:                                                        │
│    auth.js ─────── Linear OAuth 2.0                             │
│    openrouter-auth.js ── OpenRouter PKCE                        │
│    workspace.js ── Dashboard, settings, pages                   │
│    workspace-api.js ── Prompts, recommendations, comments       │
│    dispatch.js ──── Queue, tokens, consumer API                 │
│                                                                 │
│  Rendering (server-side HTML):                                  │
│    render.js ──────── Issue tree + prompt UI                    │
│    render-settings.js ── Feature toggles                        │
│    render-dispatch.js ── Queue management page                  │
│    render-prompts.js ─── Template catalog                       │
│                                                                 │
│  Core Libraries:                                                │
│    linear.js ─────── GraphQL client (issues, context)           │
│    openrouter.js ──── LLM client (streaming + non-streaming)    │
│    prompt-templates.js ── 14 handwritten templates              │
│    stage-router.js ── AI decision tree (routing prompt)         │
│    dispatch-store.js ── Queue + history (MongoDB/MangoDB)       │
│    dispatch-tokens.js ── Consumer token management              │
│    feature-defaults.js ── Toggle definitions + helpers          │
│                                                                 │
│  Client (vanilla JS, no framework):                             │
│    app.js ────── Collapse/expand, localStorage state            │
│    dispatch.js ── Prompt dispatch, queue polling, tokens        │
└─────────────────────────────────────────────────────────────────┘
```

**Storage**: MongoDB in production, MangoDB (file-based) in development. Six independent stores: sessions, user preferences, custom prompts, dispatch queue, proxy tokens, free tier usage.

**Authentication layers**:
- Session-based (Linear OAuth) for all user routes
- Bearer token for consumer dispatch API
- Bearer token for the workspace API proxy

---

## Integration Points Relevant to Follow-On Prompts

The planned feature — **follow-on prompts triggered by Claude Code** — would extend the existing prompt → dispatch → consumer → feedback loop. Here are the key integration surfaces:

### Where Prompts Are Generated

| Component | File | Role |
|-----------|------|------|
| Template definitions | `lib/prompt-template-defs.js` | 20 prompt templates (16 with `route`; `retro`, the two LIN-4248 Surveys and the LIN-4437 blind read have none) and `completionSignals` |
| Template engine | `lib/prompt-templates.js` | `generatePrompt()` entry point, availability rules |
| Formatting helpers | `lib/prompt-formatters.js` | Shared section formatters |
| Routing prompt | `lib/stage-router.js` | AI decision tree for recommendation (picks the stage) |
| OpenRouter client | `lib/openrouter.js` | LLM API calls (streaming + non-streaming) |

### Where Prompts Are Consumed

| Component | File | Role |
|-----------|------|------|
| Dispatch queue | `lib/dispatch-store.js` | FIFO queue with atomic take |
| Consumer API | `routes/dispatch.js` | Poll, take, feedback endpoints |
| Feedback model | `lib/dispatch-store.js` → `addFeedback()` | Append-only feedback on completed items |

### Where Context Is Fetched

| Function | File | Used By |
|----------|------|---------|
| `fetchIssueContext()` | `lib/linear.js` | Handwritten prompts |
| `fetchRecommendationContext()` | `lib/linear.js` | AI recommendations (two-tier parent/subtask) |

### Completion Signals (Already Defined)

Each template in `prompt-template-defs.js` includes a `completionSignals` object describing how to verify work is done. This is a natural hook point — a follow-on prompt system could evaluate these signals to determine what comes next.

### Dispatch Item Metadata

Each queued item already carries:
- `issueId`, `issueIdentifier`, `issueTitle`, `issueUrl` — issue traceability
- `promptName` — which template was used
- `target` — intended consumer (cli/web/dash)
- `repo` — target repository
- `feedback` — array of consumer responses

This metadata could drive follow-on logic: "the `plan` prompt was completed → now dispatch `implementation`."

### Feature Flags

The toggle system (`lib/feature-defaults.js`) provides a clean mechanism to gate the follow-on feature behind a new flag, consistent with how the experimental views (`roadmap`, `taskChat`, …) are gated today.

---

## Design Constraints & Principles

Any addition should respect:

1. **No frameworks, no build step** — vanilla JS, ES modules, server-rendered HTML
2. **CLI aesthetic** — monospace font, box-drawing characters, minimal color palette
3. **One prompt path** — the AI only routes (`lib/stage-router.js`); code assembles the stage prompt from the handwritten templates, so a change to prompt behavior lands in the template (or the router rules) once
4. **Workspace isolation** — all data is scoped by workspace URL key
5. **Security model** — session auth for users, bearer tokens for consumers, hashed storage for secrets
6. **Feature gating** — new capabilities behind toggles, off by default for disruptive features
7. **Rate limiting** — the agent proxy is throttled per credential (per IP until a credential has authenticated); dispatch, email sign-in sends and the other write endpoints per IP or per account; the one signed-out route that makes an account, `POST /workspace/new`, at five per address an hour behind a form nonce and a same-origin check (LIN-4687), that budget, like the email-send and Jira-link ones, counted in one store every replica shares; free tier has usage caps. Signed-out pages that only read carry no limiter

---

## Summary

Harbour transforms Linear project data into an opinionated, AI-agent-friendly workflow tool. Its prompt system (handwritten templates + AI recommendations) generates context-rich coding prompts. Its dispatch system queues those prompts for external consumers. Its feedback loop closes the circle.

The architecture is deliberately simple — server-rendered HTML, vanilla client JS, no build tooling — which makes it straightforward to extend. The existing `completionSignals`, dispatch metadata, and feedback model provide natural hooks for a follow-on prompt system that chains prompts based on completed work.
