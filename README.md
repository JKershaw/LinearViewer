# Harbour

A minimal, CLI-aesthetic web app that displays your projects and issues as a collapsible tree — backed by Linear, GitHub, Jira, or a local store — plus a growing set of focused views and an API surface for AI agents.

```
Platform Projects

▼ Backend Refactor
├─ ◐ Migrate to new database schema
│  ├─ ✓ Create migration scripts
│  └─ ○ Update ORM models
└─ ○ API versioning

▼ Mobile App
├─ ◐ Push notifications
└─ ○ Offline mode
```

## Quick start

```bash
npx @jkershaw/harbour
```

That starts Harbour on your machine and opens it in your browser, already signed in: no database to install, no account to make. It needs Node 24 or newer, as in [Setup](#3-install-and-run). It is your own machine, so there is no sign-in step; Harbour signs you in to one lasting account the first time you open it, and it listens on `127.0.0.1` only.

- Flags: `--port <n>` (default 3000; `0` picks any free port), `--data-dir <path>`, `--no-open`.
- Your data lives in `~/.harbour/data`, and Harbour keeps the secret that seals stored credentials in `~/.harbour/secrets.json` (set `HARBOUR_HOME` to move both). Run one Harbour per data folder.
- **AI features need an OpenRouter key.** Either set `OPENROUTER_API_KEY` (in your shell or in `~/.harbour/.env`), or connect OpenRouter in Settings.
- One person per machine: anyone logged in to the same computer can open `http://localhost:<port>` and is signed in as you.

### As a dev dependency

A project can install Harbour and start and stop it from its tests:

```bash
npm install --save-dev @jkershaw/harbour
```

```js
import { spawn } from 'node:child_process';

const harbour = spawn('npx', ['harbour', '--port', '0', '--no-open', '--data-dir', tmpDir], { stdio: ['ignore', 'pipe', 'inherit'] });
// Wait for the line `Harbour running at http://localhost:<port>`, then use that address.
// ... tests ...
harbour.kill('SIGTERM'); // stops it; it exits 0
```

The automatic sign-in happens on a `GET`, so a test client fetches a page first and keeps the session cookie before it writes. A write from another site, or from another port on localhost, is refused.

## Features

### Views

- **Tree View** - Hierarchical display of projects and nested issues, with Home's Running and recently moved section across all projects and an Up next list (LIN-4113)
- **Swipe** - Mobile-first triage, one issue at a time, with an integrated prompt
- **Swim** - Swim-lane / flow layout showing sequence, parallelism, and dependencies
- **Roadmap** - Narrative project summary with an at-a-glance digest, recap, and Brief; report history is browsable
- **Ship** - Radial view of work heading toward delivery
- **Observation** - Cross-workspace feed of agent sessions, drilling into per-task and per-run detail

### Interaction

- **Status Indicators** - ✓ done, ◐ in-progress, ○ todo
- **Collapsible** - Click to expand/collapse projects and sub-issues
- **Issue Details** - Click any issue to see description, assignee, dates, labels
- **Persistent State** - Collapse state saved in localStorage
- **Reset View** - One-click reset to default collapse state
- **Landing Preview** - Static projects preview for unauthenticated users
- **Mobile Friendly** - Responsive design for all screen sizes

### AI

- **AI Prompts** - Generate a focused prompt for any task from its title, description, parent, and siblings
- **AI Recommendations** - LLM-suggested next actions via OpenRouter: one routing call picks the stage, and the stage's template assembles its prompt
- **Bring Your Own Key** - Connect your OpenRouter account via OAuth, or fall back to a server key
- **Free Tier** - Rate-limited free prompts when a server free-tier key is configured

### For AI Agents

- **Dispatch Queue** - Queue prompts for external consumers (AI agents, automation) with bearer-token auth
- **Workspace API Proxy** - Token-scoped REST-like access to your workspace (read / readWrite); the wire contract is source-neutral — one shape across providers, not a passthrough to any single backend — with audit logging and rate limiting
- **Task Automation** - Endpoints for agent-driven workflows (stack, prompt, recommend, brief, status)

## Authentication

Several ways to sign in or connect a workspace source:

- **Linear OAuth 2.0** - Sign in with your Linear account, choose your workspace. Sessions last 24 hours with automatic refresh.
- **Personal Access Token (PAT)** - Set `LINEAR_ACCESS_TOKEN` for zero-config local development; you're logged in automatically.
- **Local (automatic)** - `npx @jkershaw/harbour` sets `HARBOUR_SIGN_IN=local`: on your own machine you are signed in to one lasting account with no sign-in step (see [Quick start](#quick-start)). Refused when `NODE_ENV=production`.
- **GitHub App** - Sign in with GitHub, or add a GitHub repository's issues as a workspace source. Optional — disabled until configured. See [GitHub App (optional)](#github-app-optional) below.
- **Jira Cloud** - Sign in with Jira via OAuth 2.0, or link a Jira site as a workspace source via an API token or OAuth 2.0. Reads, plus writes (creating issues, title/description/status edits, comments, labels). See [Jira Cloud (optional)](#jira-cloud-optional) below.
- **Email (magic link)** - Sign in with just an email address: Harbour emails a one-time link (15 minutes, single use) and the confirm page signs you in on the device where you open it. No password. Off by default on every server. See [Email sign-in (optional)](#email-sign-in-optional) below.
- **OpenRouter OAuth (PKCE)** - Optionally connect an OpenRouter account for AI features; returns a permanent API key stored alongside your session.

### GitHub App (optional)

GitHub login ("Continue with GitHub") and adding a GitHub repository's issues as a workspace source run through a **GitHub App installation**, not a plain OAuth App. They stay **disabled until the GitHub environment variables are set** — the settings page shows GitHub as unavailable, and `/auth/github` returns a clear "not available" message.

To enable them:

1. Create a GitHub App at [github.com/settings/apps](https://github.com/settings/apps/new) (not an OAuth App). Requesting repo/issues read permissions is enough for this integration.
2. From the app's settings page, note its **App ID**, generate and download a **private key** (PEM), and note the app's **slug** (from its settings URL).
3. Under the app's "Identifying and authorizing users" section, generate a **Client ID** and **Client secret**.
4. Add to your production `.env`:

```
GITHUB_CLIENT_ID=your-github-app-client-id
GITHUB_CLIENT_SECRET=your-github-app-client-secret
GITHUB_APP_ID=your-github-app-id
GITHUB_APP_PRIVATE_KEY=your-github-app-private-key-pem
GITHUB_APP_SLUG=your-github-app-slug
```

`GITHUB_REDIRECT_URI` is optional — GitHub falls back to the App's own configured callback URL when unset; set it only if you need a different one (see `.env.example`). After setting the variables and restarting, do a one-time manual smoke test of the GitHub login + "Add a source" flow, since CI exercises only mocked OAuth.

### Jira Cloud (optional)

Jira has two independent link paths, side by side:

- **API token** - No server config needed. Visit `/auth/jira?workspace=<urlKey>` and provide your Atlassian email, an [API token](https://id.atlassian.com/manage-profile/security/api-tokens), and your site (e.g. `your-team.atlassian.net`). Supports reads and writes (creating issues, and editing an existing issue's title/description/status and comments/labels).
- **OAuth 2.0 (3LO)** - Sign in with Jira or add a Jira site the same way as GitHub. Disabled until the Jira OAuth environment variables are set:

```
JIRA_CLIENT_ID=your-jira-client-id
JIRA_CLIENT_SECRET=your-jira-client-secret
JIRA_REDIRECT_URI=https://yourdomain.com/auth/jira/oauth/callback
```

### Email sign-in (optional)

Email is an account identity, not a workspace source: a person signs in with an address and lands on their account home (`/account`), where they connect Linear, GitHub, Jira or a local workspace. It is **off by default on every server, whatever `NODE_ENV` is** — until it is configured, the "Continue with email" CTAs are hidden and `/auth/email*` answers 503. The startup log says which mode is active (`Email sign-in: resend|console|capture|off`) and warns about a refused combination.

**Production (Resend)** — all three are required; without a valid `PUBLIC_ORIGIN` (or its alias `EMAIL_LINK_ORIGIN`) the door stays off:

```
RESEND_API_KEY=re_...
EMAIL_FROM=Harbour <sign-in@yourdomain.com>
PUBLIC_ORIGIN=https://yourdomain.com
```

- `EMAIL_FROM` must be on a domain verified with [Resend](https://resend.com), with SPF, DKIM and DMARC records in DNS.
- `PUBLIC_ORIGIN` is this server's public origin (`EMAIL_LINK_ORIGIN` is accepted as an alias for existing deployments). It also pins every other generated absolute URL to one host. Sign-in links are built from it, never from the request's `Host` header, which a direct request can forge to point a victim's link at another host.

**Local development** — `EMAIL_TRANSPORT=console` prints each sign-in link to the server log instead of sending mail. It is refused when `NODE_ENV=production`. (The Playwright server uses `EMAIL_TRANSPORT=capture`, which only works under `NODE_ENV=test`.)

Known limits of this first version:
- Workspaces don't follow you to a new device yet: after an email sign-in on a new device, reconnect each source from `/account` (cross-device restore is follow-up work).
- On a PAT server (`LINEAR_ACCESS_TOKEN`), an email sign-in doesn't pick up the PAT workspace; add sources from `/account`, or log out to let PAT auto-login run.
- Losing an account's last workspace still signs you out; sign back in by email to return to `/account`.

## Setup

### 1. Choose a Backend

Set up only the backend you want. Every backend's variables are optional, so leave the others unset.

| Backend | What it needs | Where to read |
|---------|---------------|---------------|
| Local workspace | Nothing: no keys, no OAuth app | Start the server (step 3), open `/swipe` and press **+ Local workspace** |
| Linear | A Linear OAuth application, or a personal access token | [Linear: create an OAuth application](#linear-create-an-oauth-application) below |
| GitHub Issues | A GitHub App | [GitHub App (optional)](#github-app-optional) |
| Jira Cloud | An API token (no server setup), or a Jira OAuth 2.0 app | [Jira Cloud (optional)](#jira-cloud-optional) |

#### Linear: create an OAuth application

1. Go to [Linear Settings](https://linear.app/settings) → **API** → **OAuth Applications**
2. Click **Create new OAuth Application**
3. Fill in:
   - **Name**: e.g., "Projects Viewer"
   - **Redirect URI**: `http://localhost:3000/auth/callback`
4. Save and copy your **Client ID** and **Client Secret**

> Prefer no OAuth setup for local dev? Skip straight to a [Personal Access Token](#authentication) — set `LINEAR_ACCESS_TOKEN` in `.env` and you're done.

### 2. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your credentials. The Linear lines are for Linear only; leave them unset for any other backend. The GitHub and Jira variables are in `.env.example` and in their sections above.

```
# Linear OAuth (Linear only)
LINEAR_CLIENT_ID=your-client-id
LINEAR_CLIENT_SECRET=your-client-secret
LINEAR_REDIRECT_URI=http://localhost:3000/auth/callback

# Or, for local dev without OAuth: a personal API key from linear.app/settings/api
LINEAR_ACCESS_TOKEN=lin_api_xxxxx

# Sessions
SESSION_SECRET=any-random-string-for-sessions
PORT=3000
MONGODB_URI=mongodb://localhost:27017  # Optional: uses file-based storage if not set

# OpenRouter (optional, enables AI features)
OPENROUTER_API_KEY=your-openrouter-key
OPENROUTER_REDIRECT_URI=http://localhost:3000/auth/openrouter/callback
OPENROUTER_FREE_TIER_KEY=server-key-for-free-tier  # Optional: enables free-tier access (runs per day per account)
```

### 3. Install and Run

Node.js 24 or newer is required. `.nvmrc` names the version CI tests (`nvm use` selects it), and `npm run env:check` reports anything missing.

```bash
npm install
npx playwright install   # first-time setup, for E2E tests
npm run dev              # NODE_ENV=development node server.js
```

`NODE_ENV` is required: exactly `production`, `development` or `test`. The server refuses to boot when it is unset or misspelt, and a hosted (Railway) deployment must set `production` (LIN-4679, see `docs/architecture/configuration.md`). `npm start` reads it from `.env` or the host.

Visit `http://localhost:3000`. For a local workspace, open `/swipe` and press **+ Local workspace**. For Linear, click **Login with Linear** (or, in PAT mode, you'll be logged in automatically); GitHub and Jira sign-in appear once their variables are set.

## Usage

| Action | Effect |
|--------|--------|
| Click issue title | Toggle details (description, assignee, dates) |
| Click ▼ arrow | Collapse/expand child issues |
| Click project header (on the backlog page) | Collapse entire project |
| Click "In Progress" header | Collapse/expand in-progress section |
| Click "reset" link | Reset all collapse states to default |
| Visit `/logout` | Sign out |

OAuth sessions last 24 hours (with automatic refresh); PAT sessions re-create automatically on the next visit.

## Testing

```bash
npm test        # Run unit tests + Playwright E2E tests
npm run test:unit # Run unit tests only
npm run test:hermetic # Same unit suite + fails if any test opens a non-loopback socket (what CI runs)
npm run test:hermetic:proxy # Same, with proxy env set — a connect to the proxy endpoint itself now counts as an escape too
npm run test:ui   # Run E2E tests with the Playwright UI
```

## Deployment

For production, update your `.env`:

```
LINEAR_REDIRECT_URI=https://yourdomain.com/auth/callback  # If you use Linear
SESSION_SECRET=generate-a-secure-random-string
CREDENTIAL_ENCRYPTION_KEY=<output of: openssl rand -base64 32>
```

`SESSION_SECRET` is required in production: the server refuses to start without a real value, so replace the example above with your own random string. `CREDENTIAL_ENCRYPTION_KEY` is required too: it encrypts the provider credentials Harbour stores, and the server refuses to start without 32 random bytes in base64, or against a database written with a different key. Keep a copy of it somewhere other than the host. If you use Linear, add `https://yourdomain.com/auth/callback` to your Linear OAuth app's redirect URIs. HTTPS and secure cookies are enforced in production. See [GitHub App (optional)](#github-app-optional) and [Jira Cloud (optional)](#jira-cloud-optional) above for those providers' production setup.

## Tech Stack

- **Server**: Express.js (Node.js, ES modules)
- **API**: Provider-backed (`lib/providers/`) — Linear GraphQL, GitHub REST, Jira REST v3, or a local store
- **Auth**: Linear OAuth 2.0 + PAT, GitHub App, Jira (API token or OAuth 2.0), and OpenRouter OAuth (PKCE)
- **AI**: OpenRouter API client for recommendations and prompt generation
- **Sessions**: MongoDB (production) or MangoDB file-based storage (development)
- **Frontend**: Vanilla JS, no build step
- **Styling**: Light theme, monospace font, CLI aesthetic
- **Testing**: Playwright E2E with GitHub Actions CI

## Documentation

- [`CLAUDE.md`](CLAUDE.md) - Agent-facing conventions and quick reference
- [`docs/architecture/`](docs/architecture/) - Architecture and full project reference
- [`docs/dispatch-integration.md`](docs/dispatch-integration.md) - Dispatch queue consumer guide
- [`docs/proxy-integration.md`](docs/proxy-integration.md) - Workspace API Proxy consumer guide (source-neutral)

## License

Copyright (C) 2026 John Kershaw

Harbour is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, either
version 3 of the License, or (at your option) any later version. The full text is in
[`LICENSE`](LICENSE); each source file carries the tag `SPDX-License-Identifier: AGPL-3.0-or-later`.

Harbour is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
Affero General Public License for more details.

If you run a modified copy of Harbour as a network service, you must offer the users of that
service its source code (section 13 of the licence).

The self-hosted fonts in `public/fonts/` are third-party works under the SIL Open Font
License 1.1; their notices and licence text are in [`public/fonts/OFL.txt`](public/fonts/OFL.txt).

Contributions are welcome under the same licence, signed off under the Developer Certificate
of Origin: see [`CONTRIBUTING.md`](CONTRIBUTING.md).
