Scope: authentication — Linear OAuth 2.0 and related auth flows. Moved verbatim from CLAUDE.md (LIN-2896).

## Authentication

### Linear OAuth 2.0

```
POST /auth/linear    → Redirect to Linear OAuth (with state parameter)
GET /auth/callback   → Exchange code for access token, store in session
POST /logout         → Destroy session, redirect to login
```

- Sign-out and every sign-in start (`/logout`, `/auth/linear`, `/auth/github`,
  `/auth/jira/oauth`) change the session on POST only (LIN-4682). The cookie is `sameSite: 'lax'`, so a cross-site
  link would carry it on a GET. A cross-site POST carries no cookie, but a start would then mint a new session and
  its `Set-Cookie` would replace the person's (a browser stores Lax cookies from a cross-site top-level navigation),
  so the POST runs only when `Sec-Fetch-Site` is `same-origin`, or, without it, `Origin` names this server
  (`isCrossSiteRequest`); otherwise it answers 403 with the Continue page and writes nothing. A GET to any of them writes
  nothing and draws a Continue page whose one button POSTs to the same URL and query (`lib/post-only-routes.js`).
  The paths are listed once, in `lib/components/post-only.js`; every page draws its control through
  `renderActionControl` (or `actionRow` / `renderErrorPage`), which picks a POST form for them. Settings' add-source
  hands off with a 307 so the browser re-POSTs; a 401 in the browser signs out with `signOutAndLeave`
  (`public/common.js`).
- Signing out ends this browser's session only: it revokes no proxy key and no copied prompt, for any provider
  (decision-6866a0c7). The three sign-out controls (Settings › Account, Account home, the public band) read
  "Sign out" and say so: "Ends this browser's session. It does not revoke keys or copied prompts; revoke them in Agent
  access." (`lib/components/sign-out.js`, LIN-4690; the band carries it as the button's title).
  PAT mode keeps "refresh session" on Settings, since sign-out does not stick there. The email-flow and error-page
  "Log out" controls are switch-account exits and keep their wording. Revoking is Agent access's whole-lineage Revoke.

- Sessions stored in MongoDB (production) or MangoDB file-based storage (development)
- Tokens expire after 24 hours (with automatic refresh)
- State parameter validated to prevent CSRF. One module, `lib/oauth-state.js` (LIN-4691), holds the OAuth state for the
  Linear, Jira and GitHub sign-ins: each callback checks `state` first, before it shows any provider `?error=` text (a
  failed check gets the "Session Expired" page); the check consumes the nonce, pass or fail, so it is good for one
  callback; and the nonce expires 30 minutes after begin. GitHub first-time connect is the one round trip that reuses
  it (the App install hop), re-armed with its original begin time only after the install URL was built.
- A workspace whose stored credential does not open (LIN-4661 reads it as absent) or is missing, Linear or Jira, gets a 401 page that says so
  and offers the provider's sign-in (`/auth/linear`, or the Jira OAuth add), never a link back into the workspace
  (`relinkNotice` with `RELINK_CAUSE.NO_READABLE_CREDENTIAL`, `lib/refresh-strategy.js`). The verdict is `credentialReadability`
  (`lib/connection-credential.js`): checked at the request gate when a refreshable connection-backed workspace has no token, and at
  each refresh failure that is not a revocation or a transient fault. Signing in again rewrites the credential. Every error page a
  signed-in person can reach carries Sign out (`[data-testid="frame-sign-out"]` in the public band, `lib/components/frame.js`).

### Personal Access Token (PAT) Mode

For local development without OAuth configuration:

1. Get a personal API key from: https://linear.app/settings/api
2. Set `LINEAR_ACCESS_TOKEN=lin_api_xxxxx` in your `.env` file
3. Start the server — you'll be logged in automatically

PAT mode:
- Auto-creates a session on first visit (no OAuth redirect)
- Single workspace only (tied to the token's organization)
- Token never expires (no refresh needed)
- OAuth still works alongside PAT if OAuth vars are configured
- Logout destroys session, but next visit re-creates it automatically
- Refused in production: with `NODE_ENV=production` and the token set, the server will not start (LIN-4073; see `docs/architecture/configuration.md`)

### OpenRouter OAuth (PKCE)

Users can connect their OpenRouter account for AI recommendations:

```
GET  /auth/openrouter            → Consent interstitial (LIN-2412): grant or decline durable
                                   unattended-use consent. Renders Harbour's own page — it does
                                   NOT redirect off-site. Both choices proceed to /begin.
POST /auth/openrouter/begin      → Begin the PKCE OAuth flow (S256). `consent=granted` stashes the
                                   pending-consent intent; anything else clears it, so declining
                                   still connects the key — only consent is withheld.
GET  /auth/openrouter/callback   → Exchange code for API key; persist durably per account, and
                                   record consent only when /begin stashed the intent
POST /auth/openrouter/consent    → Retroactive consent for an ALREADY-connected account
                                   (409 `not_connected` when no durable key exists)
POST /auth/openrouter/disconnect → Remove stored API key (clears the consent flag in the same write)
```

- Uses PKCE flow with S256 code challenge method
- Returns a permanent API key (no expiry, no refresh needed)
- API key persisted durably per account in `lib/user-preferences.js` as the single source of
  truth (LIN-498), stored only as an encrypted envelope (`lib/credential-envelope.js`, LIN-4661;
  one that does not open reads as no key); `req.session.openRouterApiKey` is only a request-scoped mirror
- **Consent, not the key, is the opt-in bit** (LIN-2412). `openRouterDurableConsentAt` is a
  sibling account-owned preference gating *unattended* use only; it is deliberately NEVER
  mirrored into `req.session` (pinned by `tests/unit/settings-route-consent-census.test.js`)
- Interactive requests fall back to the `OPENROUTER_API_KEY` env var if no OAuth connection.
  Unattended consumers do NOT: `resolveConsentedKeyForGroup`
  (`lib/openrouter-key-resolver.js`) requires key **and** consent and returns `null` on any
  miss — never env, never free tier

### GitHub App (Installation)

Users can log in with — or add — a GitHub source via a **GitHub App installation** flow
(migrated from a plain OAuth App; LIN-541/703/761). `routes/github-auth.js` is its own
multi-step router:

```
POST /auth/github           → Redirect to the GitHub App install page (repo picker); GET asks first (LIN-4682)
GET  /auth/github/callback  → Mint an installation token from installation_id, show repo-select page
POST /auth/github/link      → Write the binding: linkProvider(workspace, 'github', repo, creds)
```

- **Three-step flow**: install (repo picker) → callback mints an installation token → link writes the provider binding.
- **Two entry points share the routes**: a new workspace (`mode: 'new'`: the landing "Continue with GitHub",
  and the GitHub choice on Add a workspace, LIN-4705) and Settings › Sources' "Add a tracker to <workspace>"
  (`mode: 'add-source'`). Intent is carried in the **session `mode`**, not the
  OAuth `state` — both drive the same three routes.
- App-JWT internals (installation-token mint, user-to-server OAuth exchange) live in
  `lib/providers/github/app-auth.js`. `getMissingGitHubConfig()` there is the **single config
  predicate** — an empty result means the flow can be started and completed — and is the shared guard
  for both the `/auth/github` route and the settings add-source affordance.
- **Not env vars**: `GITHUB_API_BASE`, `GITHUB_OAUTH_AUTHORIZE_URL`, and `GITHUB_OAUTH_TOKEN_URL` are
  **hardcoded consts** in `app-auth.js` (the App migration centralized them as literals), not
  `process.env` reads — do not document them as environment variables.

### Email magic link (LIN-1892)

Email is an **identity type** on the durable account (`accounts.identities[]`,
`provider: 'email'`, `scope: <normalised address>`), **not** a workspace provider —
there is no `lib/providers/email`. Logic lives in `lib/email-auth.js`; the thin HTTP
layer is `routes/email-auth.js`; pages are `lib/render-email-auth.js` and
`lib/render-account-home.js`.

```
GET  /auth/email          → Form (mints a send nonce), or "You're signed in" for a live account
POST /auth/email/send     → One "check your inbox" page for every address
GET  /auth/email/confirm  → Confirm page (mints a confirm nonce); NEVER consumes the link
POST /auth/email/confirm  → CSRF checks → N2 guard → consume → sign in → /account or first workspace
GET  /account             → The account page for every signed-in account (LIN-4701, below)
POST /account/workspaces/dismiss → Dismiss a Reconnect line: marks the edge removed for the group and ends what was made for it, as removal does
```

**Availability** — `lib/email-availability.js` (zero imports) is the one predicate
behind the transport, the 503s, the landing-hero CTA (threaded as `emailEnabled`) and the
landing navbar CTA (which calls it directly). `resolveEmailTransportKind(env)`:
`'resend'` needs `RESEND_API_KEY` + `EMAIL_FROM` + a valid `PUBLIC_ORIGIN` (or its alias `EMAIL_LINK_ORIGIN`);
`'console'` needs `EMAIL_TRANSPORT=console` and not production; `'capture'` needs
`EMAIL_TRANSPORT=capture` under `NODE_ENV=test`; anything else is `null` (off).
`NODE_ENV` only refuses or scopes — it never turns email on. Only this module and
`lib/email-transport.js` read the email variables; `server.js` takes its startup line and
refusal warning from it (pinned by `tests/unit/email-import-boundary.test.js`).

**Link origin** — emailed links are built from `PUBLIC_ORIGIN` (alias `EMAIL_LINK_ORIGIN`, kept for existing
deployments; LIN-3692), never from the
request's `Host`: a forged `Host:` on `/auth/email/send` would otherwise mail a victim a
genuine token pointing at another host. Resend without it resolves to off; console/capture
fall back to the request origin (their links reach only the server log / test outbox).

**Links** — 32 random bytes (base64url), stored only as SHA-256 (`email-magic-links`,
`_id` = hash), 15-minute expiry enforced by every query, `peek` never consumes, `consume`
is an atomic `findOneAndUpdate` (single use). Sends are throttled per address (3 / 15 min
and 20 / 24 h) and per IP (10 / 15 min, a 429, counted across replicas in the shared store,
LIN-4687); there is no site-wide limit (LIN-3789), and
every send answers with the same page (no enumeration).

**Anti-spam on `POST /auth/email/send` (LIN-3771)** — a form-spam bot (many IPs, one send per
address) made per-IP and per-address caps insufficient. After the send-nonce check, and before
anything is stored or sent: a filled honeypot field (`website`, on all three send forms, not the
confirm forms) or a POST less than 2 s after the form's GET (measured from the send nonce's
existing `issuedAt`; the nonce is not consumed, so the same nonce works after the wait; the
check is 0 under `NODE_ENV=test`) is refused. The per-address 24 h cap (20, LIN-3789) sits beside the 15 min cap. Site-wide volume gets an
alarm, not a refusal: after a link is issued, if `MagicLinkStore.recentCount` (backed by the
`{createdAt:-1}` index) reaches `EMAIL_SEND_ALARM_PER_HOUR` (50, a constant, not an env var) in the
rolling hour, one `[email-auth] send volume alarm: <count> in the last hour` warning is logged,
at most once per hour per process (so one line per instance per hour when scaled out), with no
address; a count or logging failure never blocks the send.
Every refusal except the per-IP 429 is the normal check-inbox page: no mail, no row, no session
save (the 403 for a bad send nonce is also logged, as `nonce`). Each refusal logs
`[email-auth] send refused: <reason>` (`nonce`, `honeypot`, `too-fast`,
`recipient-throttle`, `recipient-daily-cap`, `per-ip-limit`) and never an
address. Volume is an alarm, never a refusal (LIN-3789): LIN-3771's shared site-wide budget let one
bot silently lock every real person out. No
third-party captcha, and no known-addresses-only mode, by decision.
A TTL index removes dead rows a day after expiry.

**Login-CSRF (G1)** — `POST /auth/email/confirm` is refused (403, nothing consumed) unless,
in this order and before any token is touched: (a) `Sec-Fetch-Site` is absent or
`same-origin`; (b) the session holds this browser's confirm nonce, minted by its own GET of
the confirm page, bound to the token, at most 15 minutes old, and single use. The session
cookie is `sameSite:'lax'` (`lib/session-options.js`, shared with the tests), so a
cross-site POST carries no cookie and so no nonce. The confirm page is served with
the app CSP (which includes `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `no-store` and `no-referrer`. The send
form carries a send nonce, so a cross-site send can't plant a session in a victim's browser.
Opening a link in another browser is supported: that browser's GET mints its own nonce and
shows an "asked for from another device" notice.

**N2 — a sign-in link never attaches an email to a live account.** If the session already
holds account P, the confirm proceeds only when the address is already on P (checked
before and again after consume); otherwise 409 with no confirm button and nothing
consumed, attached or offered. Attaching an email to a live account is a separate,
account-bound link mode (LIN-1892 S3). A sign-in-mode confirm never produces a merge offer.

**Session** — the confirm carries `workspaces`/`accountId`/`identityAuthenticatedAt`
across `regenerate()`, then calls `establishAccount(…, 'email', emailNorm, {}, null)`: a
`null` workspace writes no account↔workspace edge. Preferences and the theme cookie are
rehydrated like the provider callbacks.

**Freshness (A1).** `establishAccount` writes `identityAuthenticatedAt` only when the
arriving identity proves the session's own account: re-proof of an identity P already owns
(B1), a front-door sign-in with no live account (B2), or mint/adoption of a brand-new
account (B4). It never writes it when a new, unowned identity is linked onto an
already-live `session.accountId` (B3) — `POST /workspace/new`, a provider add-source, or a
`mode:'new'` callback carrying a live `accountId` across `regenerate()`. B3 proves only the
arriving identity, not P, so a stale session cannot refresh itself and still gets
re-auth-required (not a merge offer) on a later conflict (LIN-3140).

**The join on every add (LIN-4704).** Every arm that adds a workspace or a source answers a refused
`establishAccount` through `respondToAccountConflict` (`lib/account-conflict.js`): Linear's, Jira's and GitHub's
add-source, returning-container and new-container arms alike, so an identity that belongs to
another of your accounts offers the join (a census in `tests/unit/lin-4704-join-offer-on-every-add.test.js` fails a
hand-made "Account Conflict" page). An arm that binds onto an existing container offers a detached copy of it with
the arriving binding linked (`linkedCopyForMergeOffer`, `lib/workspace.js`); the live container is untouched until
confirm, which upserts the copy and stores any refresh token under `pending.provider`. When the live account P is
stale, "Sign in again" (`reproofUrlForAccount`) is the email re-proof whenever P has an email identity and this
server sends sign-in email: the arriving provider's own login proves only the arriving identity, never P, so it
looped. A P with no email identity keeps the arm's URL.

**Zero-workspace accounts (N1)** — a session with `accountId` and no workspaces is signed
in, not signed out: `/`, `/swipe`, `/swim` and `/ship` redirect it to `/account`, and PAT
auto-login (`lib/pat-session.js`) skips it. Connecting GitHub from `/account` reuses the
`github:<userId>` container (the LIN-2802 fresh-container gate requires an existing
workspace). Since LIN-4701 the account's workspaces follow it to a new device (below), and
removing the last workspace keeps an account with an email identity signed in, on `/account`.

### Signed-out requests: default-deny (LIN-4683)

A request with no signed-in session (no workspace and no `accountId`) is refused unless the one
public list names its method and path. The list and the gate are `lib/public-routes.js`
(`PUBLIC_ROUTES`, `isPublicRoute`, `signedOutGate`); `server.js` mounts the gate once, right after
PAT auto-login. A refused request gets what `workspaceFromUrl` gives a signed-out one: a JSON 401
`Not authenticated` on an API path, a redirect to `/` otherwise. A signed-in request is not touched:
which workspace it may act on is still each handler's check (`workspaceFromUrl` and the rest).

- The list names the public pages, assets, sign-in flows, `POST /workspace/new`, the token-held
  pages (`/t/:token`, held connection links, the runner kit), and two `credential` prefix rows,
  `/api/proxy/*` and `/api/dispatch/*`: the bearer APIs an agent, the runner and the dispatch
  consumer call with no session, which the gate passes to the route's own token check.
- Matching is Express's own (`routePattern` compiles a row with Express's Layer): case-insensitive,
  one optional trailing slash, no percent-decoding. HEAD is answered by a GET row.
- What runs before the gate (static `public/`, the vendor assets, body parsers, session, hydration,
  PAT auto-login, `/health`) can still answer; the census pins that list (`PRE_GATE_LAYERS`).
- The same list is the signed-out route census's table:
  `tests/unit/lin-4640-signed-out-route-census.test.js` boots the server and fails on a route that
  answers signed-out with no row, a stale row, a credential route that answers with no credential,
  or a new layer before the gate. A route a signed-out visitor needs gets a row with its reason.
- `isAuthExemptPath` (`lib/guest-task-path.js`) answers a different question (skip session mint and
  token refresh); every path it exempts has a row.

### Local sign-in: `HARBOUR_SIGN_IN=local` (LIN-4613)

What `npx @jkershaw/harbour` (`bin/harbour.js`) sets: a Harbour on its own machine signs its one person in with no
email or provider step (John, 6 Dec). `lib/local-sign-in.js` holds all of it; the policy value is read through
`lib/sign-in-policy.js` (`localSignIn`), and server.js refuses it in production and with PAT mode on.

- **One lasting owner account.** `createEnsureLocalSession`, mounted beside PAT auto-login and above `signedOutGate`,
  signs a signed-out visitor in by `establishAccount(..., 'local', LOCAL_OWNER_SCOPE, ...)`, find-or-create by
  identity, so an expired cookie or a second browser gets the same account. Its preferences are applied and its
  workspaces restored (`workspaceRestore.reconcile`), as at the email confirm; with none yet the first local workspace
  is made by `addLocalWorkspace` (`routes/workspace.js`), the local-workspace create route's own body. The
  abandoned-account sweep (`lib/abandoned-local-accounts.js`) never judges an account holding the owner identity.
- **Only a request the browser says is not from another site.** A session is minted only on `GET` or `HEAD` with
  `Sec-Fetch-Site` absent, `none` or `same-origin` (`mayStartLocalSession`, an allow-list). A cookieless POST is never
  the way in, so an auto-submitting form on another website meets the gate signed out (finding-3232e195). A visitor
  left signed out (a link from another site) sees one door on the landing, "Open your Harbour", a same-origin link to
  `/`.
- **Only this machine.** The server listens on `127.0.0.1` (`listenHost`). `createLocalRequestGuard`, above every
  layer, answers 421 to a `Host` that is not `localhost`, `127.0.0.1` or `[::1]` (no DNS rebinding) and 403 to a
  state-changing request whose `Sec-Fetch-Site` is `cross-site` or `same-site`, or (no `Sec-Fetch-Site`) whose
  `Origin` is not `http://<Host>`: once the owner holds a cookie, `SameSite=Lax` would still send it with a POST from
  another port on localhost.
- **Accepted:** another user logged in to the same machine can reach `localhost` and is signed in as the owner.

### Email-only sign-in: `HARBOUR_SIGN_IN=email` (LIN-4702)

One setting, off by default (`lib/sign-in-policy.js`, a zero-import leaf; predicate `emailOnlySignIn`). With
`HARBOUR_SIGN_IN=email` email is the only way in: Linear, Jira, GitHub and local stop minting an account or signing a
returning identity in for a session with **no account**, and stay as workspaces a signed-in account adds. Unset (or
empty) is today's behaviour byte for byte, so a locally hosted Harbour is unchanged. It is closed in three places:

- **The seam.** `establishAccount` (`lib/account-session.js`) returns `{ ok: false, reason: EMAIL_FIRST_REASON }`
  before any read or write when the session has no `accountId` and the provider is not `email`. A session with an
  account is not affected (add-source links onto it; a conflict still offers the merge). Every caller answers that
  reason with `respondEmailFirst` (`lib/account-conflict.js`, 403 "Sign in with email first", a link to
  `/auth/email`), never the conflict or merge page, after taking the arriving workspace and any pending pick out of
  the session.
- **The starts.** Each `PUBLIC_ROUTES` row says what it is under the policy (`emailOnly`: `redirect`, `seam`, `email`,
  `needs-account`, `not-sign-in`). `signedOutGate` sends a session with no account from every `redirect` row (the
  Linear, GitHub and Jira starts, the Jira API-token form, the held-connection entries and
  `POST /workspace/new`) to `/auth/email` with a 303, before an OAuth round trip that could only end in the seam's
  refusal. Callbacks and picks (`seam`) are left to `establishAccount`.
- **The doors.** `signInDoors` (`lib/components/landing-hero.js`) returns email alone, and the landing hero, the
  previews' band (`renderPreviewSignIn`, derived from it, so `/swipe`, `/swim`, `/ship`) and the agent guide all
  draw that list; the band also drops "+ Local workspace".

`server.js` refuses to boot with the policy on and `isEmailSignInAvailable()` false (nobody could sign in), with PAT
mode on (it signs every visitor in as the token's owner, not by email; production already refuses PAT), or with any
other value (a typo must not leave the doors open). Completeness is the census,
`tests/unit/lin-4702-email-only-census.test.js`: it fails on an unclassified `establishAccount(` caller or signed-out
row, and drives every `seam` site signed out with a valid state through its real handler. Before turning it on in
production, count live accounts with no email identity (D7 of plan-38a81de8, LIN-4703): for them the policy is a
lockout.

### Creating a local workspace: `POST /workspace/new` (LIN-4687)

The one public route that makes an account with no credential (`routes/workspace.js`). Three
checks run before anything is read or written, cheapest first, so a refusal saves no session row,
sets no cookie and writes no account, edge, registry row or seed:

1. **Same origin** (`isCrossSiteRequest`, `lib/post-only-routes.js`, the test the session-changing
   routes use, LIN-4682): refused when `Sec-Fetch-Site` is present and not `same-origin`, else when
   `Origin` is present and does not name this server (`null` included). A form nonce alone is not
   bound to a browser, so this is what stops another site posting through a visitor's browser.
2. **Form nonce** (`lib/form-nonce.js`): stateless and signed, never stored in the session
   (`saveUninitialized:false` holds, so a signed-out page view writes no session row). It is the issue
   time, rounded down to the minute, and an HMAC-SHA256 truncated to 128 bits over it and the form's
   purpose, under a key derived from the session secret with its own label; `server.js` installs the
   secret at boot (`installFormNonceSecret`), and a process without one uses a random key of its own.
   Refused: missing, malformed, wrong MAC (another purpose's or another secret's included), older
   than 48 hours, more than 5 minutes in the future. There is no least form age: a one-button form can
   be submitted within a second of the render, and instances' clocks can differ.
3. **Per-address limiter** (`createWorkspaceCreationLimiter`): five an hour per address as
   `trust proxy` reports it (`PROXY_HOPS`, 2: Railway's socket peer and edge hop, `lib/client-address.js`), an IPv6 address by its /64, a plain 429; skipped in test mode
   (`isTestMode`). It runs last, so a cross-site or bad-nonce flood spends none of an address's
   budget; a request that passes the checks and then fails still spends one. The count is shared by
   every instance (`lib/rate-limit-store.js`, `rate-limit-hits`), so it survives a restart or deploy. It
   is a rolling hour, one row per accepted create, the address stored only as an HMAC under a key
   derived from the session secret. If the store cannot be reached the route answers the 503 retry
   page and writes nothing. `createWorkspaceRoutes` will not build without the limiter. Two live checks let
   ten creates through: `trust proxy` was 1, so `req.ip` was Railway's rotating edge hop, not the
   visitor (finding-b883452c blamed replicas; production runs one instance). In production each
   process logs once whether `req.ip` matches Railway's `X-Real-IP` (`createClientAddressCheck`),
   never the address.

The email-send per-IP limiter and the `POST /auth/jira/link` limiter (LIN-4692) count in the same
store under their own prefixes. Built without one, those routers pass in test mode and refuse
(503) otherwise, never counting per process. `tests/unit/lin-4687-rate-limiter-store-census.test.js`
fails on a `rateLimit(` that neither passes a store nor sits on its allowlist (the per-credential
proxy and dispatch limiters, finding-bcaf5af7).

Every form posting here renders the one spec, `lib/components/local-workspace-form.js`, which mints a
fresh nonce per render: the login page, workspace-not-found, account home, the signed-out previews'
band and the signed-in rail. Pages carrying it answer `Cache-Control: private, no-store`
(`defaultCacheControl`). `tests/unit/lin-4687-local-workspace-form-census.test.js` renders each place,
verifies its nonce, and fails on a hand-written form posting to the route.

### Free Tier (Run-Limited)

When `OPENROUTER_FREE_TIER_KEY` is set, users without an OpenRouter connection get a free allowance of fresh **runs per account per UTC day**. Prompts themselves are unlimited.

- Where the plan and the allowance live (LIN-3706): `lib/plan-allowance.js`, a leaf module with no repo imports. It holds the plan table (`PLANS`; production ships one row, Free: 10 runs a UTC day, 50 prompts a UTC hour), `FREE_FOR` (who counts as Free for which purpose, as data with a reason per row), the allowance reading (`readAllowanceEnv` once where `server.js` builds the store, `allowanceOf`), the UTC day and hour windows, the run-limit codes and their status, and the three refusal / answer shapes. `lib/chat-request.js` reads the facts (`readPlanFacts`) and asks the table (`resolveChatCredential`, `resolveOpenRouterSource`, `isFlagFreeTier`, `isFreeTierOffered`); `lib/free-tier-store.js` keeps the collection reads and writes. A later plan is a row in `PLANS` plus a cell in `FREE_FOR`; the plain-boolean sites that remain are listed in `docs/plan-allowance-design.md` (1e).
- API key source priority: user OAuth > env key > free tier key > none
- Per-account daily limit: `FREE_TIER_RUN_LIMIT` fresh runs per UTC day (default 10, resets at midnight UTC); the count is read by `GET /workspace/:urlKey/api/dispatch/quota`, and a run-gate denial is a `RUN_LIMIT_REACHED` 429 carrying `freeTier.used: true` + `runsUsed`
- Prompts are never refused for a person's daily usage. The only prompt refusal is the global hourly safety net (`Service busy, try again later`, 50/hour across all workspaces), which resets at the top of the next UTC hour
- Feedback intake title generation (`POST /workspace/:urlKey/api/feedback`, LIN-3635) draws on the same hourly net when it would use the shared key; on refusal (or a gate fault) the ticket is still filed with the `Feedback: <first line>` title. The route is also limited to 5 submissions per 10 minutes per account (IP fallback)
- Per-workspace prompt counts are still recorded best-effort for the KPI chart, but they never refuse a prompt
- Uses atomic check-and-increment (`tryUse()`) to prevent race conditions
- Settings shows `N of L runs left today`; Go and the run-step rung show the run allowance and are disabled at 0 (copy and generation stay enabled)
- Returns 429 with usage metadata when a limit is exceeded
- Free-tier calls are **clamped to one model**, ignoring the workspace preference and any
  per-request override, so a free user can never bill an arbitrary/expensive model against
  the operator's shared key (LIN-513). The clamp lives in the `forceDefault` branches of
  `resolveWorkspaceModel`/`resolveAiOperationModel` (`lib/workspace-preferences.js`) and
  returns **before** the prefs lookup, so it fails closed. `resolveRoadmapModelOverride`
  (`routes/workspace-api-roadmap.js`) is the same gate on the LIN-819 per-request override path.
- The **value** it clamps to is `resolveFreeTierModel()` (`lib/openrouter.js`, LIN-1333):
  `OPENROUTER_FREE_TIER_MODEL` when set to an id in the free-tier allowlist `FREE_TIER_MODEL_IDS`, else
  `DEFAULT_MODEL`. Only that value is configurable — the precedence above is unchanged.
  It **fails closed**: an uncurated value is ignored (never passed unchecked to
  OpenRouter) and warned about once at startup via `getFreeTierModelConfigWarning()`,
  since a silent downgrade would otherwise hide the operator's typo. The var is scoped to
  the free tier: workspaces with no stored preference keep getting `DEFAULT_MODEL`, so the
  two can diverge (e.g. a cheaper free tier than the paid default).


### A removed workspace's edge (LIN-4700)

When a person removes a workspace (`POST /workspace/:urlKey/remove`, `routes/workspace.js`, on
both arms, the last-workspace one included), its edge in `account-workspaces` is **marked**
`removedAt`, never deleted, for every account in their merge group (`markRemovedForGroup`,
`lib/account-workspace-store.js`, over `resolveAccountGroup`). The mark is written before any
teardown, and a failed write answers a retry page with nothing torn down. It is the only
record of a removal: a GitHub Connection is never released, so a Connection still being there
says nothing. `bindAccountToWorkspace` clears the mark, so re-adding the workspace by any path
makes it live again. `mergeAccounts` copies edges with their marks (`copyEdgesToAccount`)
and never changes an edge the survivor already has. The edge's other readers (the owner
below, `lib/workspace-people.js`, `lib/openrouter-key-resolver.js`, `hasForeignHolder` in
`lib/workspace-urlkey.js`, the owner checks in `lib/connection-credential.js`, rule 3 of
`lib/abandoned-local-accounts.js`) do not read `removedAt`, so a marked edge counts for them
exactly as a live one (`tests/unit/lin-4700-removed-edge-readers.test.js`). Restoring an
account's workspaces on a new device (LIN-4701) reads the mark.

Every drop of a session workspace names why: `removeWorkspace(session, workspaceId, cause)`
(`lib/workspace.js`) takes `'removed'` (the person removed it; the edge is marked) or `'lost'`
(its credential failed, in `server.js`; the edge stays live), and throws on anything else.
`tests/unit/lin-4700-remove-workspace-cause-census.test.js` fails a call that names neither.

### The workspace list follows the account (LIN-4701)

A session's workspace list is rebuilt from its account (`lib/account-workspace-restore.js`,
`createWorkspaceRestore`): at email sign-in and merge confirm, and on a page navigation (a GET
for HTML) once the session's stamp is a minute old (`workspaceReconcileDue`, `lib/session-codec.js`;
the middleware runs right after the session, never blocks the request, and logs a failure).

- **What it reads.** The merge group's edges (`listEdgesForAccounts` over `resolveAccountGroup`):
  a workspace is live when any group edge is unmarked, removed when every one is marked. For a live
  one, the urlKey registry row (`getRegistryEntriesByIds`) gives urlKey and provider, and the group's
  Connections (`createAccountReferentReader`, `lib/connection-credential.js`, injected so the
  Connection read stays in its three modules) give its bindings. A local workspace needs only its row.
- **What it writes.** A restorable workspace the session does not hold is added as a
  connection-backed entry (`{provider, scope, connectionId}` bindings, no credential; hydration fills
  the token per request) or a local one. An entry the account marks removed is dropped
  (`removeWorkspace(..., 'removed')`), but only an entry that does not count against the cap: a
  session-only entry carrying its own credential is never judged by the account, and an entry with
  no edge at all is never dropped. PAT sessions are not reconciled.
- **What it binds (LIN-4758).** After the drops, a workspace the session holds that has no edge
  document of any kind, anyone's, edges marked removed included (`listWorkspacesWithNoEdge`, the
  store's first-edge rule), is bound to the viewer through `bindAccountToWorkspace`, so the viewer
  is its first binder and so its owner, as at sign-in. One query covers every such entry, and only
  entries the group holds no edge for are asked about. Each bind records its registry row
  (`recordWorkspace`). A failed read or bind is logged and skipped, and one count line `healed=N` is
  logged when there was any such workspace. A workspace that has edges, none of them the owner, is
  never bound or given an owner here (see Workspace ownership below).
- **Reconnect.** A live edge with no Connection naming it (revoked and released, or from before
  Connections), or no registry row, is a Reconnect line on `/account`, never a session entry. It
  offers the provider's add-source sign-in and Dismiss, which marks the edge removed for the group and, as `POST /workspace/:urlKey/remove` does, evicts and deletes the owner credentials, revokes the proxy tokens, Simple Dispatcher keys and share links made for it, and releases its Connection referent (a GitHub Connection is retained, D13).
- **The lost list (no loop).** A drop with cause `'lost'` records the workspace on the session's
  `lostWorkspaces` (`lib/workspace.js`), and the reconcile does not re-add it while it is there,
  even though its Connection is kept: it shows as Reconnect instead. Any add path clears the entry
  (`upsertWorkspace`). A fresh sign-in starts with no list, so it tries once more; a same-account
  regenerate (provider callbacks, the GitHub install flow, email confirm) carries the list.
- **D10.** The three places that ended a session whose list emptied (`ensureValidToken` and
  `handleWorkspaceRemoval` in `server.js`, the last-workspace arm of the remove route) keep it when
  the account has an email identity (`accountKeepsSessionWithoutWorkspaces`), and land on `/account`.
  An account without one is signed out as before.
- **The cap.** `MAX_WORKSPACES` counts only entries that carry their own credential
  (`countsAgainstCap`); connection-backed and local entries do not count, and are never refused.
- **The account page** (`lib/render-account-home.js`) shows who is signed in, where they are, their
  workspaces, Reconnect lines, adding a workspace and signing out; the band names the email
  (`session[ACCOUNT_EMAIL_FIELD]`, lib/session-codec.js, refreshed by each reconcile) and the active workspace.
- **Add a workspace** (LIN-4705) is the account page's `#add-workspace` section, drawn by
  `lib/components/add-workspace.js`, the one reader of a provider's `entryCta` for adding: each tracker's start with
  the line it declares (`entryCta.makes`), the blank (local) form, and a line pointing to Settings › Sources for adding
  a tracker to a workspace you have. The rail's one "Add workspace" and workspace-not-found (for a viewer with
  workspaces) link to it; Settings › Sources only adds to the workspace you are in (no Linear row, no "as a new
  workspace"). So `GET /account` also answers a session holding workspaces but no account (a PAT session, dev only),
  from that session's own list, with no email line and no sign-out; a session with neither still goes to `/`
  (`tests/unit/account-home.test.js`; census `tests/unit/lin-4705-add-workspace-census.test.js`).

### Workspace ownership (LIN-1892)

A workspace's **owner** is its `role: 'owner'` edge in `account-workspaces`. It is
written by `bindAccountToWorkspace` (`lib/account-workspace-store.js`) for a workspace's
first binder, in the **same write** that inserts the edge (LIN-4758): the bind first reads
whether the workspace has any edge at all (`_isFirstEdge`; an edge marked removed counts), and
when it has none the upsert's `$setOnInsert` carries `role: 'owner'`. Any existing edge makes
the binder a plain member, whatever its dates. A failed lookup throws and writes nothing. The
`account_workspaces_one_owner` partial unique index (`lib/db-indexes.js`) keeps concurrent first
binders to one: the loser's owner insert gets E11000 and is retried once as a plain upsert, so it
becomes a member and its sign-in succeeds. Before LIN-4758 the mark was a second write after the
insert, and a failure between the two left a workspace owner-less for good (the crash gap); that
can no longer happen, but workspaces it left behind remain (below). Read the owner with
`getWorkspaceOwnerAccountId(workspaceId, accountStore)`, which resolves a merged owner to its
survivor and returns `null` when there's no owner edge. This is unrelated to the
credential-scope `ownerAccountId`.

**An owner-less workspace that has members is never fixed from its edges.** Edges alone can't
tell a crash-gap workspace from one whose owner erased their account
(`docs/runbooks/account-erasure.md`), so nothing reads edges to pick an owner: not the bind, not
the reconcile, not `checkWorkspaceOwner` / run controls, which stay a guard that never grants on
read. Such a workspace needs a **hand fix**. The workshop-only owner backfill (LIN-3142) does
**not** cover the ones bound after its cutoff: it only assigns workspaces whose earliest edge
predates that cutoff.
Count them with the dry-run's bucket (e) (`--s1-deployed-at`, below); the production count is
asked for in finding-575b7e76.

The owner edge is what gates the **runner copy** (LIN-3131 / LIN-3059 S2b): a session may mint
one only when `getWorkspaceOwnerAccountId` says it owns the workspace. The mint route
(`routes/proxy-tokens-admin.js`, `POST .../api/proxy/tokens` with `{ "runner": true }`) calls
`ProxyTokenStore.mintGrantBootstrap` with **server-resolved** grants `['take','dispatch']` — a
client can never name a grant (`400 GRANTS_NOT_CLIENT_SETTABLE`) — and a fixed `runner` lifetime
profile (1h bootstrap / 24h working, `lib/proxy-scopes.js`). The owner seam is
`lib/workspace-owner.js`'s `checkWorkspaceOwner`, late-bound in `server.js` via
`proxyTokenStore.setOwnerCheck(...)` after `accountWorkspaceStore` exists; unwired, erroring, or a
corrupt `mergedInto` chain fails closed as `503 OWNER_CHECK_UNAVAILABLE`. Ownership refusals are
`409 WORKSPACE_OWNER_UNSET` (no owner edge) and `403 GRANT_OWNER_ONLY` (a different account owns
it); `503 GRANT_OWNERLESS` is a session with no account. Any signed-in member may list keys and
revoke a grant-less one. Only the owner may revoke a runner (grant-bearing) credential
(`403 RUNNER_OWNER_ONLY` otherwise). Revoking any key revokes its whole lineage, the bootstrap and
the working token exchanged from it, grant-less or not (LIN-4689, `ProxyTokenStore.revokeToken`). Keys are revoked at Settings ›
Agent access, not the Proxy page ([proxy-integration.md](../proxy-integration.md)). `dispatch` is
**enforced** on the four enqueue routes (LIN-4313 adds the periodical mint) (`requireGrant('dispatch')`, LIN-2884 T3 / LIN-3136): the
runner copy carries it, as do the owner's driver copies (`{ "purpose": "driver" }`, `['dispatch']`
only, the 48h `worker` profile), the Proxy page's "read-write + dispatch" Agent Prompt
(`{ "purpose": "agent" }`, `['dispatch']` only, the 48h `worker` profile, label
`agent-prompt-dispatch`) and the orchestrators the server declares it for (kickoff child,
owner Autopilot dispatch, feedback autopilot).

The same owner edge also gates the **legacy dispatch-token mint** (LIN-3137 / LIN-2884 J5). A
legacy dispatch token is a take path (new ones expire after 90 days, LIN-3618; older rows keep working until expired), so only the workspace owner may mint one:
`POST /workspace/:urlKey/api/dispatch/tokens` reuses the same owner seam and refusal vocabulary —
`403 GRANT_OWNER_ONLY` (a different account owns it), `409 WORKSPACE_OWNER_UNSET` (no owner edge),
`503 GRANT_OWNERLESS` (the session has no account), `503 OWNER_CHECK_UNAVAILABLE` (seam unwired,
throwing, or a corrupt `mergedInto` chain) — and writes nothing on any refusal. This is a **mint
gate only**: existing tokens keep authenticating (the verify path has no owner branch), and
`GET`/`DELETE` on the same path are unchanged.

Workspaces that already have an edge when this lands get **no** owner automatically;
assigning them is an operator decision (LIN-1892 Open decision 2). Until an owner is assigned,
the owner-gated mints (the runner copy and the legacy dispatch token) refuse with
`409 WORKSPACE_OWNER_UNSET`. A workspace with **no**
edge at all (seen only in sessions: the dry-run's bucket (c)) can't be told apart from a new
one, so whoever binds it first becomes its owner and it leaves bucket (c): a sign-in, or, since
LIN-4758, the next reconcile of a session holding it (above). Run the dry-run **before**
deploying to see that population.
To see the numbers, run the read-only dry-run
against the store (`MONGODB_URI`, else the MangoDB dir `HARBOUR_DATA_DIR`/`./data`):

    node scripts/dry-run-workspace-ownership.mjs --s1-deployed-at 2026-10-01T00:00:00Z

It prints a summary, then JSON:

- (a) workspaces with one canonical account;
- (b) workspaces with more than one;
- (c) workspace ids seen in sessions with no edge. This is a lower bound, since sessions last 30 days;
- (d) accounts with only local identities;
- (e) workspaces first bound after the given deploy instant that still have no owner, i.e.
  a crash between the insert and the owner mark before LIN-4758 wrote both in one write, or an
  owner who erased their account. New crash-gap workspaces no longer arise, so (e) counts old
  data and erasures; each needs a hand fix (above). (e) is only computed with `--s1-deployed-at`.

It uses only `find`/`countDocuments`, and never prints a session id, token or identity
credential.

### urlKey registry (LIN-3700)

Every path that binds an account to a workspace also records `{id, urlKey, provider}` in the `workspaces` collection, one row per urlKey (`_id` = urlKey), through `recordWorkspace` (`lib/workspace-registry.js`). It is step 1 of LIN-3394: best-effort and after success, so it can never change a bind, session or redirect, and no backfill or unique index uses it yet. It stays informational: a missing row keeps today's behaviour. Two read it: the people reader (`lib/workspace-people.js`, LIN-4493) and, since LIN-4688, signed-out access. With no owner session row, the connection-first arm (`resolveConnectionBackedAccess`, `lib/connection-credential.js`) reads the row by `_id` = urlKey (`WorkspaceStore.getRegistryEntry`, never `getWorkspaceByUrlKey`, which can answer a durable workspace record first) and reads Connections for its `provider` when that is `linear` or `jira`; anything else, no row or a store error keeps the `linear` fallback. Signed out, owner Connections for the provider on the urlKey that span more than one `unitId` (another org or site, so another tenant) fail closed (`owner_signed_out`), since no binding names one (decision-fa404b11, refined by decision-8a9f3612); same-unit Connections, as after an account merge, are served as before. The 13 sites are the `establishAccount` calls with a workspace id, plus the held-new owner edge (recorded only after the owner check) and the merge-confirm bind (only when a workspace is pending; `pending.workspace` carries tokens and reaches nothing but `recordWorkspace`). Email sign-in (a null workspace; email is an identity, never a provider), held add-source and `routes/test.js` do not record (nor does the owner backfill, a workshop-only hand run outside the app since LIN-4751).

Contract for the later steps: two ids binding one key (legacy Jira teammates) leave the last binder's `id`; a Linear rename makes a new row and leaves the old one; `provider` is the active provider at the last bind (informational; at five sites the write precedes `linkProvider`, so a legacy providerless workspace reads `linear`). Removing a workspace deletes nothing, so its row keeps the dead id until the key is re-bound, with one exception: a Full account erasure of an Alone workspace deletes the row, because `lib/account-erasure.js` lists `workspaces` as workspace-scoped by `urlKey`.
