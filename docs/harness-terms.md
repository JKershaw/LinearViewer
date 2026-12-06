# Harness terms

What each harness vendor's official terms say about running their CLI unattended from another
tool, on the person's own machine, with the person's own login. Harbour and its dispatcher do this
every time they start a run. Read for LIN-4732, before v0.3.0.

**Read on 2026-12-06.** Terms change, so each row gives the page and the date it was read. Before
each release, re-read every link below and update the date, or say what changed (see
[Re-read before each release](#re-read-before-each-release)).

This is our reading of public pages. It is not legal advice, and no vendor has confirmed it.

## The rule every path keeps

A run launches the person's own **unmodified** CLI, signed in with **their own** login, on
**their own** machine. Harbour never holds, copies off the machine, pools or resells a harness
credential, and never offers a vendor's sign-in inside its own UI. Each vendor below allows this
path. What they forbid is lifting the CLI's token into other software, routing other people's
usage through one account, and modifying the CLI.

## Summary

| Harness | Verdict for Harbour's path | Open point |
| --- | --- | --- |
| Claude Code | Allowed: the person signs in to the unmodified binary with their own plan or key | Settled on our reading: v0.3.0 ships as is and Anthropic is not asked (decision-8a557984, 2026-12-06) |
| Codex | Allowed: `codex exec` with the person's saved login | None. Never use app-server auth; never copy `auth.json` |
| opencode | Allowed: the CLI is open source; its hosted terms do not cover the local CLI | None for opencode. The limits come from the model providers behind it |
| Antigravity | Allowed: the unmodified CLI headless (`agy -p`) from another harness | None. No adapter yet ("Not now" in LIN-4710) |

Nothing found rules a path out.

## Claude Code (Anthropic)

**Verdict: allowed.**

- [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), read 2026-12-06,
  section "Authentication and credential use":
  - The permission: "Nor does it prevent an end user from signing in to the unmodified Claude Code
    binary with their own Claude subscription, including where a platform hosts Claude Code".
  - The ban: "Anthropic does not permit third-party developers to offer Claude.ai login into their
    own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on
    behalf of their users." And: "developers may not collect, store, or intermediate Claude.ai
    credentials or session tokens — sign-in to a Claude account must complete through Anthropic's
    own flow."
  - "Developers building products or services that interact with Claude's capabilities, including
    those using the Agent SDK, should use API key authentication". This fits the 5 Dec decision in
    LIN-4710 to keep Claude Code as it is and build no Agent SDK driver.
  - Section "Acceptable use": "Advertised usage limits for Pro, Max, and Ultra plans assume
    ordinary, individual usage of Claude Code and the Agent SDK."
- [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (effective Oct 8, 2025; these
  cover Free, Pro, Max and Ultra), read 2026-12-06, forbid "Except when you are accessing our
  Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the
  Services through automated or non-human means, whether through a bot, script, or otherwise."
  The legal page's sentence above is that explicit permission for the unmodified binary.
  Anthropic also documents unattended use itself:
  [Run Claude Code programmatically](https://code.claude.com/docs/en/headless) ("To run Claude
  Code in non-interactive mode, pass -p").
- **Commercial Terms.** The legal page, section "Can customers offer Claude Code in their products?",
  says: "Unless we've mutually agreed otherwise, preinstalling or running Claude Code in your
  products or services (e.g. in hosted sandboxes or other agent infrastructure) requires agreeing
  to our Commercial Terms of Service and complying with the conditions below". The conditions are
  "The Claude Code binary must not be modified" and "Customers may not pay for, resell, or
  intermediate Claude usage on their end users' behalf", with each end user signing in with their
  own credentials. Harbour meets every condition. The text does not settle whether a free,
  open-source dispatcher on the person's own machine counts as "your products or services".
  **Our reading:** the conditions that carry the weight are met, and the carve-out covers the
  person's own sign-in. This was raised to the person as question-359015e9. On 2026-12-06
  they chose to ship v0.3.0 as is on this reading and not to ask Anthropic (decision-8a557984).
  Anthropic has not confirmed it.
- **Naming.** The same section allows "You can accurately say, in plain text, that your product
  has Claude Code preinstalled or that it runs Claude Code", but not the Claude Code or Anthropic
  names or logos in our own product name or logo. Harbour's plain-text "Claude Code" harness label
  is fine.
- **Where it binds.** The dispatcher launches the person's installed `claude` with its own login
  and never reads or copies its credentials. It reads `ANTHROPIC_API_KEY` and similar variables
  only to label the run's billing lane (`detectClaudeCodeLane` in simple-dispatcher's
  `request-usage.js`), and never sets them. Safety guidance (not a terms ban) on
  `--dangerously-skip-permissions`, and the person's own plan limits, go in the first-run Trusted
  notice: LIN-4730 (finding-ae480914).

## Codex (OpenAI)

**Verdict: allowed, using `codex exec` with the person's saved login.** This settles the
"ambiguous" note in LIN-4732: running headless on a ChatGPT login is documented. The ambiguity
came from app-server auth, which Harbour does not use.

- [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode), read 2026-12-06:
  "codex exec reuses saved CLI authentication by default."
- [App Server](https://learn.chatgpt.com/docs/app-server), read 2026-12-06: "App-server
  authentication has never been permitted for commercial or hosted services." Local and
  open-source apps may keep using it, but OpenAI recommends Sign in with ChatGPT instead. So:
  drive `codex exec`, never app-server auth.
- [Maintain Codex account auth in CI/CD](https://learn.chatgpt.com/docs/auth/ci-cd-auth), read
  2026-12-06. This page is about copying `auth.json` onto CI runners, which Harbour does not do,
  but its rules bound what the adapter may do:
  - "Do not share the same file across concurrent jobs or multiple machines." And: "Use one
    auth.json per runner or per serialized workflow stream." ChatGPT tokens refresh and rotate, so
    copies drift apart. So: run against the person's real `~/.codex` and never copy `auth.json`
    into a per-session home.
  - "The right way to authenticate automation is with an API key." And: "Do not use this workflow
    for public or open-source repositories." These are about a copied login on a shared runner.
    On the person's own machine the login is already there. Still, this is OpenAI's stated
    preference, so the adapter takes whichever login the person has set up and never picks one for
    them.
- [Terms of Use](https://openai.com/policies/row-terms-of-use/) (updated January 16, 2026), read
  2026-12-06, forbid "Automatically or programmatically extract data or Output". We read that as
  scraping. It does not cover OpenAI's own documented non-interactive mode.
- **Where it binds.** Harbour accepts `codex` as a harness (LIN-4734) and handles no Codex
  credential. The dispatcher's Codex adapter is not written yet: LIN-4718 carries these rules
  (finding-36c2c78c). Never set `OPENAI_API_KEY` or `CODEX_API_KEY` for the person. The health
  check reports only `codex login status`.

## opencode (Anomaly)

**Verdict: allowed.** The limits come from the model providers behind opencode, not from opencode.

- [Terms of Use](https://opencode.ai/legal/terms-of-service) (effective Nov 25, 2026), read
  2026-12-06: "our open source software that is not provided to you on a hosted basis is subject
  to the open source license and terms set forth on the applicable repository where you access
  such open source software, and such license and terms will exclusively govern your use of such
  open source software." The local CLI falls under its open-source licence. The Terms cover
  opencode's hosted services.
- [Changelog v1.3.0](https://opencode.ai/changelog/v1.3.0) (Mar 22, 2026), read 2026-12-06:
  "Removed anthropic oauth plugin". The linked
  [PR #18186](https://github.com/anomalyco/opencode/pull/18186), titled "anthropic legal
  requests" and merged 2026-03-19, says: "Remove anthropic references per legal requests". This
  matches Anthropic's ban above on routing plan credentials through third-party apps.
- Officially supported logins: GitHub Copilot
  ([GitHub changelog, 2026-01-16](https://github.blog/changelog/2026-01-16-github-copilot-now-supports-opencode/):
  "GitHub is officially supporting using your Copilot Pro, Pro+, Business, or Enterprise
  subscription with OpenCode"), and OpenAI's
  [Sign in with ChatGPT](https://learn.chatgpt.com/docs/sign-in-with-chatgpt) page lists OpenCode
  among its "Open-source integrations". Both read 2026-12-06.
- **Not without a fresh check:** an Anthropic subscription login, community Anthropic-auth
  plugins, or opencode's [Claude Agent](https://opencode.ai/docs/claude-agent/) provider. That
  provider "runs Claude Code on your machine" as the model backend for opencode's own agent loop,
  and its docs describe rotating between several Claude accounts. No Anthropic text covers that
  use.
- **Where it binds.** Today's runner uses the `openrouter` provider, which is API-key based.
  simple-dispatcher's `opencode-launch.js` copies `auth.json` and `mcp-auth.json` into each
  session's home, so any credential the person holds there travels with it, including an
  Anthropic OAuth token if they have one. It stays on the machine, but it is a place to fix:
  LIN-4719, the opencode 2 port (finding-25c3e575).

## Antigravity (Google)

**Verdict: allowed for launching the person's own CLI headless. Ruled out for anything that lifts
its token.**

- [Google Antigravity Additional Terms of Service](https://antigravity.google/terms), read
  2026-12-06. Forbidden: "(a) using entitlements or credentials (such as OAuth tokens) provided
  by the Antigravity service directly within third-party software, tools, or services outside the
  official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing
  the Antigravity harness to act as a raw model proxy for an external agent loop or inference
  backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users."
  Permitted: "running the unmodified Antigravity harness through its supported interfaces—such as
  wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a
  tool or subagent from another harness, using the Antigravity CLI in headless mode, or
  configuring it through supported customization and extension mechanisms ... is permitted."
- [FAQ](https://antigravity.google/docs/faq), read 2026-12-06: "Yes, running the unmodified
  Antigravity CLI in headless mode ( agy -p )—including calling it as a tool or subagent from
  another harness—is permitted under our Terms of Service."
- **Where it binds.** No adapter yet; it is on LIN-4710's "Not now" list. When one is built, it
  launches `agy -p` with the person's own login and never reads the token.

## Re-read before each release

Terms pages change without notice. Before publishing a release:

1. Open every link on this page and check that each quoted sentence is still there, word for word.
2. Update each "read" date, or record what changed and whether it rules a path out.
3. Raise anything that rules a path out before the release ships.

The v0.3.0 release ticket (LIN-4733) carries this as a check.
