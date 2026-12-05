# Dispatch API Integration Guide

This guide explains how to build a consumer service that receives prompts from the Linear Viewer dispatch queue.

## Overview

The Dispatch API allows external consumers (AI agents, automation tools, custom services) to receive prompts queued from the Linear Viewer. Users dispatch prompts from the web interface, and consumers poll for and claim those prompts for processing.

**Key features:**
- Token-based authentication for consumers
- Atomic take/claim operations (prevents duplicate processing)
- 24-hour TTL with automatic cleanup
- Workspace isolation (tokens are scoped to a single workspace)
- Target-based routing (`cli`, `web`, `dash`, or `local`) so consumers only process items meant for them

## Quick Start

```bash
# 1. Poll for available items
curl -H "Authorization: Bearer YOUR_TOKEN" \
  https://your-instance.com/api/dispatch/poll

# 2. Take an item atomically
curl -X POST -H "Authorization: Bearer YOUR_TOKEN" \
  https://your-instance.com/api/dispatch/take/ITEM_ID

# 3. Post feedback after processing
curl -X POST -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message": "Done!", "url": "https://github.com/repo/pull/1"}' \
  https://your-instance.com/api/dispatch/feedback/ITEM_ID
```

## Authentication

### Getting a Token

A dispatch token is what Harbour's pages call a **Simple Dispatcher key** (LIN-4698). The workspace owner makes it in
Settings › Taking work (`/workspace/:urlKey/settings/taking-work`), in its Simple Dispatcher section:

1. Sign in to Harbour as the workspace owner
2. Open Settings › Taking work
3. Under Simple Dispatcher, open "New Simple Dispatcher key", keep or change its name, and press "Make the key"
4. **Copy the key immediately** - it's only shown once. It starts `hbd_` (`lib/harbour-token-format.js`)
5. Once your consumer has polled with it, reload the page (or press "Check again"): the section's "Working?" row reads
   "Last used …". It reads "not seen lately" when the key's last call is older than 20 minutes

The same section lists every live Simple Dispatcher key with its expiry and last use, and revokes one. It is separate
from the Claude Code runner (its own section on the same page) and from agent keys (Settings › Agent access).

Minting is **owner-only** as of LIN-3137 (LIN-2884 J5): a dispatch token (it expires after 90 days, LIN-3618) is a
take path, so only the workspace's owner can create one. A non-owner member is refused `403
GRANT_OWNER_ONLY`; an ownerless workspace is refused `409 WORKSPACE_OWNER_UNSET` until an owner
is assigned; a session with no account is refused `503 GRANT_OWNERLESS`; and an unavailable owner
check (unwired/throwing/corrupt edge) is `503 OWNER_CHECK_UNAVAILABLE`. This is a **mint gate
only** — existing tokens keep working and listing/revoking are unchanged.

Alternatively, tokens can be created via API (requires session authentication as the owner):

```bash
POST /workspace/:urlKey/api/dispatch/tokens
Content-Type: application/json

{ "label": "My Consumer" }
```

Response:
```json
{
  "tokenId": "uuid",
  "token": "hbd_<43 base64url chars>",   // LIN-3795: new tokens are prefixed (hbd_ dispatch, hbp_ proxy); older tokens are unprefixed 43 chars and stay valid
  "label": "My Consumer",
  "expiresAt": "2027-01-17T12:00:00.000Z",
  "message": "Token created. Save this token now - it cannot be retrieved later."
}
```

### Using the Token

Include the token in the `Authorization` header:

```
Authorization: Bearer YOUR_TOKEN
```

## Consumer API Endpoints

### Poll for Items

Retrieves all available items in the queue without removing them.

```
GET /api/dispatch/poll
Authorization: Bearer <token>
```

**Response:**
```json
{
  "items": [
    {
      "id": "uuid",
      "prompt": "The prompt text...",
      "promptName": "blocked",
      "kind": "blocked",
      "issueId": "linear-issue-uuid",
      "issueIdentifier": "LIN-42",
      "issueTitle": "Fix authentication bug",
      "issueUrl": "https://linear.app/workspace/issue/LIN-42",
      "workspace": {
        "urlKey": "workspace-key"
      },
      "dispatchedAt": "2024-01-15T10:30:00.000Z",
      "dispatchedBy": "account-id",
      "expiresAt": "2024-01-16T10:30:00.000Z"
    }
  ]
}
```

#### Workspace halt (`halt`, optional, LIN-2994)

When an operator has requested a halt for the token's workspace, the response carries a
top-level `halt` key:

```json
{
  "mode": "pause",
  "setAt": "2024-01-15T10:30:00.000Z",
  "setBy": "account-id"
}
```

`mode` is `"pause"` or `"stop"`. `setBy` may be `null` (for example, a legacy proxy token
with no recorded creator).

`halt` is **omitted entirely** when unset, so the body is exactly `{ "items": [...] }` — it
is never `halt: null` here, unlike the operator GET responses described below, which return
`{ "halt": null }` when unset. The key is additive: consumers that read only `data.items`
are unaffected (simple-dispatcher `queue.js:168-172`), so the example client and the
`jq '.items[].id'` loop below stay correct as written.

**A halt is a request, not enforcement by Harbour.** The runner honors it, but Harbour does not enforce it itself: `POST /api/dispatch/take` does not check
it. Setting and clearing a halt is owner-only. It is per-workspace, and under degradation it can be silently absent from a poll — see
the [degraded-mode runbook](runbooks/harbour-degraded.md#halt-caveats) for the caveats. A
halt is set and cleared through the [Workspace API Proxy](proxy-integration.md#operator-halt-lin-2994-decision-4)
or the dashboard; the request/response shape for those surfaces is not repeated here.

### Take an Item

Atomically claims and removes an item from the queue. If the item has already been taken by another consumer or has expired, returns 404.

```
POST /api/dispatch/take/:itemId
Authorization: Bearer <token>
```

**Success Response (200):**
```json
{
  "item": {
    "id": "uuid",
    "prompt": "The prompt text...",
    "promptName": "blocked",
    "kind": "blocked",
    "issueId": "linear-issue-uuid",
    "issueIdentifier": "LIN-42",
    "issueTitle": "Fix authentication bug",
    "issueUrl": "https://linear.app/workspace/issue/LIN-42",
    "workspace": {
      "urlKey": "workspace-key"
    },
    "dispatchedAt": "2024-01-15T10:30:00.000Z",
    "dispatchedBy": "account-id",
    "expiresAt": "2024-01-16T10:30:00.000Z"
  },
  "dispatchId": "uuid"
}
```

The top-level `dispatchId` field is identical to `item.id` and is exposed as a
convenience for consumers that want to forward it to
`POST /api/proxy/foreman/status` as the `dispatchId` body field. See
[Forwarding `dispatchId` to foreman status](#forwarding-dispatchid-to-foreman-status)
below.

**Error Response (404):**
```json
{
  "error": "Item not found or already taken"
}
```

### Post Feedback

After taking an item, consumers can post feedback to report progress, results, or links back to the user.

```
POST /api/dispatch/feedback/:itemId
Authorization: Bearer <token>
Content-Type: application/json

{
  "message": "Analyzing issue LIN-42...",
  "url": "https://github.com/repo/pull/42",
  "urlLabel": "Pull Request #42"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `message` | string | Yes | Feedback message (max 2000 chars) |
| `url` | string | No | Link URL (e.g., PR, deployment) |
| `urlLabel` | string | No | Display text for the link |
| `key` | string | No | Idempotency key (LIN-4556): 1-128 characters of `A-Z a-z 0-9 . _ : / -`, starting with a letter or digit. A post whose key the item already holds stores nothing and answers `duplicate: true`, so a retry after a lost reply is safe. A malformed key is a 400 (never dropped) |

Secrets in `message`, `url` and `urlLabel` are masked to `[redacted]` before the entry is stored
(LIN-4556, `lib/dispatch-feedback-masking.js` over the `lib/secret-scan.js` rules), on this route and on
`POST /api/proxy/runner/feedback/:id`. A continuation chunk `(assistant-text i/n)`, i > 1, is also scanned
joined to chunk i-1, so a secret cut at the chunk seam is masked.

**Constraints:**
- Only the token that took the item can post feedback (strict ownership)
- Only items with `status: 'taken'` accept feedback — that is the **stored** status. A row that reports `status: "blocked"` on the proxy wire (LIN-2079, a derived read-time status) is still stored `taken` and still accepts feedback
- Rate limited to 100 requests per minute per IP

**Success Response (200):**
```json
{
  "success": true,
  "feedbackCount": 1
}
```

A keyed post the item already holds (LIN-4556) also answers 200, with `"duplicate": true` and the
current `feedbackCount`. Only a key the item holds reads as a duplicate: a keyed post to an item that is
gone or not yours is the 404 below, as without a key.

**Error Response (404):**
```json
{
  "error": "Item not found or feedback not allowed"
}
```

Feedback entries are displayed in the dispatch history UI and are **retained for the life of the project** (dispatch history has no time-based expiry; LIN-3157 B+D, LIN-3163).

### Consumer Heartbeat (LIN-1952)

Optional. A consumer may report its host load and session counts so the operator can pace lanes
from one read (`GET /api/proxy/heartbeats` on the Agent API) instead of guessing. It is a different
channel from the per-item `[working]` line: it is about the consumer, not an item. It adds to, and
does not replace, last-poll tracking: a heartbeat does not refresh the token's
`lastUsedAt`, so it never counts as a poll.

```
POST /api/dispatch/heartbeat
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{
  "schema": 1,
  "consumerKind": "simple-dispatcher",
  "instanceId": "random-per-process-start",
  "sentAt": "2026-10-18T12:00:00.000Z",
  "intervalMs": 60000,
  "uptimeSec": 3600,
  "platform": "darwin",
  "lastPollOkAt": "2026-10-18T11:59:58.000Z",
  "pollIntervalMs": 5000,
  "loadAvg1": 1.2, "loadAvg5": 0.9, "loadAvg15": 0.7,
  "cpuCount": 8,
  "hostMemFreeBytes": 1200000000,
  "hostMemTotalBytes": 17179869184,
  "activeSessionCount": 3,
  "heldSessionCount": 1,
  "runnerContractVersion": 3
}
```

- **Required:** `schema` (`1`), `consumerKind` (`[a-z0-9-]{1,32}`), `instanceId` (`[A-Za-z0-9._-]{1,64}`,
  random per process start), `sentAt` (ISO), `intervalMs` (integer, 1000-3600000).
- **Optional:** `uptimeSec`, `platform` (at most 16 chars), `version` (at most 40), `lastPollOkAt` (ISO),
  `pollIntervalMs`, `loadAvg1`, `loadAvg5`, `loadAvg15`, `cpuCount`, `hostMemFreeBytes`,
  `hostMemTotalBytes`, `activeSessionCount` (sessions running now), `heldSessionCount` (parked waiting
  for a follow-up), `authStoppedWorkspaces` (workspaces the consumer has paused because Harbour
  rejected their token: an array of at most 16 names, each `[A-Za-z0-9._-]{1,64}`; one bad element drops
  the whole field), `runnerContractVersion` (positive integer: the top-level `"version"` of the runner
  contract the consumer is pinned to, `lib/runner-kit/contract.json`; not the consumer's own `version`; at most
  `Number.MAX_SAFE_INTEGER`) (LIN-4632). Send only what you actually measure; never a guess or a
  placeholder `0`.
  Unknown keys, non-finite numbers, over-long strings and any value that fails its field's check are
  dropped; the rest of the beat is kept. Hostnames, usernames, paths and
  content must not be sent.
- `hostMemFreeBytes` is what `os.freemem()` reports. It is **not** "available" memory and reads low on macOS.
- **Responses:** `204` accepted; `400` (error envelope) for an invalid or over-4 KB body (an oversize
  body is a `400`, not a `413`); `401` without a valid token. Limit: 100 requests a minute per IP.
- A beat replaces the previous one for the same workspace and `instanceId`, expires 15 minutes
  after it arrives, and a workspace keeps at most 20 live instances (the oldest is evicted).
  Harbour reads a consumer as stale after 3 x `intervalMs`.
- A Harbour that predates this route answers `404`; a consumer should log that once and carry on.
- `POST /api/proxy/runner/heartbeat` takes the same body under the runner `take` grant, for any runner-gate
  consumer that measures these fields. The runner kit (`lib/runner-kit/`) is deliberately not a producer and
  sends no beat (LIN-3636): the `heartbeat` row of `lib/runner-kit/contract.json` says why. Its
  `runner.heartbeat` file is a local liveness mtime for its broker, never sent.

### Minting a Broker Bootstrap Token

```
POST /api/dispatch/broker-token
Authorization: Bearer <token>
```

Mints a fresh, single-use `kind:'bootstrap'`/`scope:'readWrite'` proxy token scoped to the
calling dispatch token's own workspace. This is a narrow, internal-use endpoint — it exists so
a consumer that already holds a live dispatch token but has lost its working proxy credential
(for example, Simple Dispatcher's stall-failsafe reaper re-arming a broker-armed session at
refire time, which has no fresh `item.bootstrapToken` to reuse) can obtain a new one without a
human re-dispatching. Exchange the minted token via `POST /api/proxy/token` exactly like any
other bootstrap (see the Workspace API Proxy integration guide).

**Success Response (201):**
```json
{
  "token": "hbp_<43 base64url chars>",   // LIN-3795: prefixed bootstrap; legacy unprefixed 43-char bootstraps still work
  "expiresAt": "2024-01-17T10:30:00.000Z"
}
```

#### Token ownership, and what an ownerless dispatch token does here

Every dispatch token carries a `createdBy` (the account that created it), stamped at creation.
A token created before that field existed has `createdBy: null` — an **ownerless** token — and
this endpoint stamps whatever it finds onto the bootstrap it mints, never fabricating an owner.

That matters because an ownerless bootstrap is **dead on arrival**: it exchanges fine, then
fails `503 TOKEN_HAS_NO_OWNER` on every workspace-scoped verb (while still returning `200` on
`/instructions` and `/agent/status`), and anything the resulting session mints inherits the
same defect. Ownerless tokens minted here were the confirmed cause of a multi-hour halt of
four autopilot trees on 2026-07-25.

Behaviour is therefore switchable, server-side, via `DISPATCH_OWNERLESS_BROKER_COMPAT`:

| Server setting | Ownerless caller | Owner-stamped caller |
| --- | --- | --- |
| default (compat on) | `201`, mints an ownerless bootstrap, logs the hit | `201`, unaffected |
| `off` | `503` before minting, naming ownership as the cause | `201`, unaffected |

With the lane `off` the refusal is not specific to this endpoint: the proxy token store itself
refuses any `kind: 'bootstrap'` mint with no owner, so **no** server-side path can produce one
(LIN-1582). An already-issued ownerless bootstrap still exchanges normally — the exchange mints
a standard working token, so a consumer holding one is never stranded mid-flight; it is the next
*mint* that is refused.

**Error Response (503) — ownerless caller, with the compat lane switched off:**
```json
{
  "error": "Dispatch token has no owner (LIN-1448)",
  "message": "A bootstrap minted for an ownerless dispatch token cannot resolve a workspace credential, so it is refused rather than handed over dead. The workspace itself is unaffected — re-issue this dispatch token from an account that has the workspace connected, then point the runner at the new token."
}
```

The fix on the consumer side is the same either way: **re-create the dispatch token** while
signed in (which stamps an owner) and point the consumer at the new value. As of LIN-3137 that
re-creation must be done **as the workspace owner** — a non-owner gets `403 GRANT_OWNER_ONLY`, and
a workspace with no owner edge gets `409 WORKSPACE_OWNER_UNSET` until an owner is assigned. `GET
/workspace/:urlKey/api/dispatch/tokens` reports `hasOwner` per token so you can tell which of
your tokens still need re-issuing — an ownerless one is also flagged on the Dispatch page.

Callers should treat any non-2xx response from this endpoint as "mint failed" and fall back to
their own degraded-but-safe behavior.

#### Declared refire: the optional `itemId` body (LIN-3135)

A session launched as a declared orchestrator carries a server-written grant declaration on its
dispatch row, and its bootstrap carries the `dispatch` grant. A refire that mints a plain
bootstrap would come back grant-less. To re-mint the declared credential, send the id of the
session's **current live row**:

```
POST /api/dispatch/broker-token
Authorization: Bearer <token>
Content-Type: application/json

{ "itemId": "550e8400-e29b-41d4-a716-446655440000" }
```

`itemId` is the only input the server reads from the body. Anything else in it (`grants`,
`declaredGrants`, an owner, a `urlKey`, a verb) is ignored. The workspace always comes from the
dispatch token, and the grants, owner and workspace always come from the stored declaration.

| Request | Outcome |
| --- | --- |
| No body, or no `itemId` (today's callers) | `201 { token, expiresAt }`: the grant-less mint above, byte-for-byte unchanged, and no store read |
| `itemId` for a row with no declaration, or a row not found in this workspace | `201 { token, expiresAt }`: the same grant-less mint, for any caller |
| `itemId` for a declared row, caller bound satisfied | `201 { token }`: a bootstrap minted from the **recorded** owner, workspace and grants (`worker` lifetime profile). `expiresAt` is omitted on this branch |
| `itemId` present but not a UUID string (`null`, `""`, a number, an object…) | `400 Invalid item ID format`, before any lookup |

**Caller bound.** The declared re-mint happens only when both of these hold:

- **B1:** the calling dispatch token was created by the declaration's recorded owner.
- **B2:** the caller took that row (`status: taken`, `takenByTokenLabel` equals the calling
  token's label), and the row has no terminal marker (`[done]`/`[failed]`/`[aborted]`/…) on its
  own feedback.

A queued, expired or cancelled row, a row another token took, a member's token, and an ownerless
token all fail the bound. So does an older or terminal row in a follow-up lineage: always send the
current live row. A bound failure is refused. It never degrades to a grant-less mint that looks
declared.

**Refusals on the declared branch.** Every one is non-2xx and mints nothing:

| Status | `code` | Cause |
| --- | --- | --- |
| `403` | `REFIRE_CALLER_NOT_PERMITTED` | the caller bound failed. One generic body for every reason; the reason (`owner-mismatch`, `not-taker`, `terminal`, `status-unreadable`) is only in the server log `[dispatch] broker-declared-remint-refused` |
| `403` | `GRANT_OWNER_ONLY` | the recorded owner no longer owns the workspace (ownership changed since launch) |
| `409` | `WORKSPACE_OWNER_UNSET` | the workspace has no owner |
| `503` | `GRANT_OWNERLESS` | the stored declaration names no owner (a corrupt record) |
| `400` | `INVALID_GRANTS` | the stored declaration is otherwise corrupt |
| `503` | none | the declaration lookup or the owner check failed transiently; retry |

**Precondition: an owner-stamped runner token.** Because of B1, a runner authenticating with an
**ownerless** dispatch token (see above) can never get a declared refire. Its refire of a declared
orchestrator stays grant-less until the token is re-issued as owned, the same step as LIN-1448
part 1.

**Residual window.** The server reads the declaration twice: once to apply the bound, and once
inside the shared re-mint helper, which mints from what it reads. If the row disappears between
the two reads, the result is the plain grant-less mint for this caller, never a declared one.

**Interim: refire of an orchestrator needs a fresh launch.** Simple Dispatcher's broker caller
does not send `itemId` yet (LIN-3135's hand-back to the Simple Dispatcher owner). Until it does,
every refire through this endpoint is grant-less. A stall-failsafe refire of a declared
orchestrator therefore comes back without `dispatch` and cannot enqueue children. Launch a fresh
session instead. Old callers keep working unchanged, and a new caller against an older server
gets the grant-less mint (the body is ignored), so either side can ship first.

### Signaling Completion (terminal markers)

A taken item's lifecycle `status` stays `'taken'` while the consumer runs — there is no
separate "complete" call. Instead, **signal completion by prefixing a feedback message
with a terminal marker**. The server derives a terminal status from the last feedback
entry whose `message` begins with one of these markers (case-insensitive):

| Marker | Derived status | Meaning |
|--------|----------------|---------|
| `[done]` | `done` | Work finished |
| `[complete]` | `done` | Alias for `[done]` |
| `[failed]` | `failed` | Work could not be completed |
| `[aborted]` | `aborted` | Run was abandoned (e.g. no live session to resume) |
| `[skipped]` | `skipped` | A cascade abort was **refused** because a human is still in the session — terminal-**benign** (the session is still live), NOT a close. See [Cascade close](#cascade-close-closing-a-session-subtree) |

`[skipped]` is terminal but **benign and distinct from `[aborted]`**: it means nothing ended, so a watcher must **not** treat it as a failure, must **not** retry it, and it does **not** wake an up-chain parent. For example, a final feedback `message` of `"[done] Landed the fix in PR #42"` marks the
item `done`. Until such a marker is posted the item reads as `taken`. Watchers (the proxy
watch/list endpoints and the dashboard Loop feed) read this derived status so they can poll
a field instead of parsing prose — so always end a run with exactly one terminal marker.

### The `[ticket]` marker (LIN-2242/LIN-2243 — worker lanes only)

A **worker lane** ([`docs/worker-lane-prompt.md`](./worker-lane-prompt.md)) carries an ordered
ticket list through its own research → implement → review → close-out loop, entirely inside one
dispatch. The terminal markers above describe the LANE's own lifecycle (one `[done]`/`[failed]`
at the very end); they say nothing about which of the lane's several tickets that covers, or how
far through the list it got. A lane emits one additional, non-terminal marker at **each ticket
transition** — an extra feedback entry alongside its ordinary claim/close-out comments, not a
replacement for them.

The vocabulary is six states: `[ticket] LIN-XXXX started`, `[ticket] LIN-XXXX done — <one line>`,
`[ticket] LIN-XXXX blocked — <reason>`, `[ticket] LIN-XXXX refused — <reason>`,
`[ticket] LIN-XXXX dissolved — <reason>`, and `[ticket] LIN-XXXX trimmed — <reason>`. `LIN-XXXX` is
a placeholder for the task's identifier exactly as Harbour renders it, whatever the provider:
`LIN-123` (Linear), `#55` (GitHub), `ABC-12` (Jira), `LOCAL-1` (local). Both the relay and the parser
accept `#<digits>` or `<KEY>-<digits>` (`#\d+|[A-Z][A-Z0-9]*-\d+`, case-blind, LIN-2805); the
placeholder itself has no digits, so a lane that echoes it relays nothing. Those six are
listed inline, in backticks, rather than as a fenced block — a fenced list of them would itself be
an example of the one shape that never relays. `docs/worker-lane-prompt.md`'s Step 5 presents them
the same way, for the same reason (LIN-2450).

**The shape the lane writes is load-bearing, and getting it wrong is silent.** The relay that reads
a lane's turn text for this line (`walkTicketMarkers` in `simple-dispatcher/transcript.js`) requires
the marker to be **unfenced** — never inside a ` ``` ` or ` ~~~ ` block, since fenced lines are
blanked out before the marker check ever runs — and **individually isolated**: its own paragraph,
with a blank line (or the very start/end of the message) immediately above *and* immediately below
it. Two marker lines placed back to back with no blank line between them are **both** dropped, the
same as a marker sitting inside a fence. There is no error on either path, so the wrong shape reads
on every downstream surface as "nothing happened here" rather than as a failure anyone would notice.

A turn closing one ticket, written correctly, looks like this in the lane's own message text:

Ticket verified closed, PR merged, CI green.

[ticket] LIN-XXXX done

Closing more than one ticket in the same turn means giving each marker its own isolated paragraph —
never stacking them on consecutive lines:

[ticket] LIN-XXXX done

[ticket] LIN-YYYY blocked — needs a Linux host with tmux

This is a **separate, orthogonal vocabulary** from the terminal markers above — `[ticket] ... done`
is never read as the dispatch's own terminal status, and it does not derive `status`. It is parsed
by `parseTicketMarkers` (`lib/session-telemetry.js`) into an ordered per-lane ticket walk
(`{identifier, state, outcomeLine, timestamp}`), surfaced as "ticket N so far" on the Observation
card and Live Console lane chip and as a full walk on the per-session page — the surfacing that
makes a stalled tail in a long ticket list operator-visible instead of hiding behind a healthy-
looking heartbeat.

**Delivery mechanism (LIN-2423).** The marker line is text the agent writes in its ordinary turn
output — it is never a separate API call the agent makes. A consumer is responsible for actually
relaying that line into `dispatch-history.feedback[]` as its OWN entry (`kind:'status'`, an
existing, already-recognized value — an unrecognized `kind` only drops the `kind` field at
ingest, never the entry itself); a marker that only ever reaches a Linear/board comment never
reaches `parseTicketMarkers` at all, since it reads feedback exclusively. `simple-dispatcher`'s
reference implementation does this with a delta-cursor relay (`postTicketMarkerDelta` in
`hook.js`, mirroring the existing tool-activity/assistant-text relay shape) wired at every
`action.type` branch the Stop hook's `switch` handles (`block`/`self-check`/`zero-tool-
challenge`/`defer`/`blocked`/`failed`/`complete` — there is no single tail every branch funnels
through), placed BEFORE that branch's own terminal/park status post so a marker is never the LAST
`feedback[]` entry ahead of a park status. Harbour's `parseParkedWait` no longer depends on that
ordering: since LIN-4240 it skips `[ticket]` markers when it looks for the newest state-bearing
entry. A reader that keys off the literal latest entry still does depend on it. A second emit site rides `reapers.js`'s
in-flight heartbeat pass, so a long-running lane's markers surface live rather than only in one
end-of-run batch. Because the hook process and the heartbeat daemon are separate OS processes
racing on the same delta cursor, a **bounded duplicate post** of the same marker line is possible
and must be tolerated downstream. The bound is precise, not universal: `parseTicketMarkers`
already resolves it harmlessly (last-array-position-wins per identifier), and
`terminal-marked-task-cost.js` already dedupes its own per-lineage ticket set via a `Set` before
counting — so a duplicate changes nothing observable for either of those identifier-keyed folds.
It is **not** harmless for an order-sensitive reader that keys off only the LATEST feedback
entry: the ordering guarantee above only orders one process's own two calls, and cannot order a
second process's concurrent, racing post — so such a reader can transiently see the duplicate
marker in place of the status entry it expected there. `parseParkedWait` is not such a reader
(LIN-4240: `[ticket]` markers are skipped, so a duplicate cannot hide a park from it). Never claim
a stronger "no double post" or "changes nothing observable on any consumer" guarantee than that.

**`done` must be gated on exactly the same verified evidence as the lane's own close-out comment
for that ticket — a landed, CI-green, verified commit — never on intent** ("I merged", "I think
I'm finished"). An intent-gated marker would be a new premature-completion surface. Non-success
states are first-class, not an afterthought: `[ticket] LIN-1971 blocked — needs Linux host + tmux`
is often the single highest-value line a lane emits all day — surface it with the same marker
discipline as `done`, never as prose buried inside a close-out comment only.

### Forwarding `dispatchId` to foreman status

If your consumer also writes foreman status entries via
`POST /api/proxy/foreman/status` (the proxy API used by autonomous agents),
you should forward the dispatched item's ID as the `dispatchId` body field.
This lets the server's loop reconstruction (`lib/pipeline-loops.js`, see LIN-245)
join your status entry to the **exact** dispatch attempt it belongs to instead
of guessing by timestamp window.

The field is optional and fully back-compatible — omit it if you're not using
the foreman status API. When present it must be the same string returned in
either `dispatchId` or `item.id` from the take response.

```javascript
// 1. Take a dispatched item
const takeRes = await fetch(`${API_BASE}/api/dispatch/take/${itemId}`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${DISPATCH_TOKEN}` }
});
const { item, dispatchId } = await takeRes.json();

// 2. Do the work...
const result = await processPrompt(item);

// 3. When recording a foreman status entry for this work, pass dispatchId
//    so the Pipeline view can join it to the exact loop:
await fetch(`${API_BASE}/api/proxy/foreman/status`, {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${PROXY_TOKEN}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    taskIdentifier: item.issueIdentifier,
    action: 'implementation',
    status: result.ok ? 'completed' : 'failed',
    summary: result.summary,
    dispatchId           // ← forward the dispatch identity
  })
});
```

**Why it matters.** Without `dispatchId`, the loop reconstruction library has
to guess which dispatch attempt a foreman entry decorates by checking whether
its timestamp falls inside the dispatch window. That guess is correct in the
common case but ambiguous when the same issue is dispatched multiple times in
overlapping windows. Forwarding `dispatchId` removes the ambiguity entirely
and is the recommended pattern for any consumer that posts foreman status.

## Queue Item Schema

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique item ID (UUID) |
| `prompt` | string | The prompt text (up to 100KB) |
| `promptName` | string | Display name (e.g., "blocked") |
| `kind` | string | Stable task classification — a prompt-template key (`research`, `plan`, `implementation`, `review`, …) or `"custom"` for freeform prompts. Read this instead of inferring the task type from `promptName`. See [Task Kind](#task-kind). |
| `issueId` | string | Linear issue UUID (nullable) |
| `issueIdentifier` | string | Human-readable issue ID, e.g., "LIN-42" (nullable) |
| `issueTitle` | string | Issue title (nullable) |
| `issueUrl` | string | Full URL to the Linear issue (nullable) |
| `target` | string | Dispatch target: `"cli"` (default), `"web"`, `"dash"`, or `"local"`. See [Target Routing](#target-routing) |
| `repo` | string | The runner's folder override, or `null`. Stored verbatim (opaque); Harbour does not validate it — the consumer resolves it against its own folder namespaces. See [Repo Override](#repo-override-runner-folder-override) (nullable) |
| `model` | string | **Execution** model the consumer should use to *run* this prompt (the value it passes to its own CLI, e.g. `claude --model`), or `null`. OpenRouter `provider/model` naming convention (e.g. `"anthropic/claude-opus-4.8"`). Opaque and forwarded blindly; `null` means no default was resolved, so the consumer's own default applies. See [Execution model](#execution-model-model) (nullable) |
| `harness` | string | **Execution** harness the consumer should use to *run* this prompt (e.g. `"claude-code"`, `"opencode"`), or `null`. Opaque and forwarded blindly; `null` means the consumer's own default applies. See [Harness](#harness-harness) (nullable) |
| `terminal` | string | **Terminal-emulator driver** the consumer should launch this session in (e.g. `"terminal"`, `"iterm"`, `"kitty"`, `"tmux"`), or `null`. Opaque and forwarded blindly; `null` keeps the consumer's own default. See [Terminal](#terminal-terminal) (nullable) |
| `effort` | string | **Effort level** for the consumer to pass to its own CLI (e.g. `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`), or `null`. Opaque and forwarded blindly; an out-of-set value is accepted with a server-side warning, never rejected. `null` means no default was resolved, so the consumer's own default/precedence chain applies. See [Effort](#effort-effort) (nullable) |
| `followUpTo` | string | The `id` of an earlier dispatch whose session this item should resume, or `null`. See [Follow-ups](#follow-ups) (nullable) |
| `force` | boolean | When `true`, the consumer should **override a runner-side guard**: on a follow-up it resumes even a wedged/sleeping session; on a single abort it force-closes even a human-continued session. Defaults to `false`; meaningful only alongside `followUpTo` **or** a single `abort`, and never with `cascade`. See [Follow-ups](#follow-ups) / [Cascade close](#cascade-close-closing-a-session-subtree) |
| `abort` | boolean | When `true`, this item asks the consumer to cancel/close an existing session (named by `abortTo`) instead of running a prompt. Defaults to `false`. See [Aborting a session](#aborting-a-session) |
| `abortTo` | string | The `id` of the dispatch whose session should be aborted, or `null`. Required when `abort` is `true`. See [Aborting a session](#aborting-a-session) (nullable) |
| `cascade` | boolean | When `true` on an abort, `abortTo` names a subtree **root** and Harbour expands the call into one abort per descendant session. Defaults to `false`; requires `abort`, mutually exclusive with `force`. See [Cascade close](#cascade-close-closing-a-session-subtree) |
| `sessionId` | string | The `id` of the autopilot dispatch that spawned this worker, or `null`. Groups worker dispatches into one autopilot session (any target). See [Autopilot sessions](#autopilot-sessions) (nullable) |
| `waitForFollowUps` | boolean | Opt-in completion hold (default `false`). When `true`, the consumer should hold the session open at completion to receive in-session follow-ups instead of finalizing. See [Completion hold](#completion-hold-waitforfollowups). |
| `workspace.urlKey` | string | Workspace identifier |
| `dispatchedAt` | string | ISO 8601 timestamp when item was queued |
| `dispatchedBy` | string | Account ID of who dispatched (nullable) |
| `expiresAt` | string | ISO 8601 timestamp when item expires |

## Follow-ups

A **follow-up** resumes an existing session instead of starting a fresh one. It is an
ordinary queue item that carries one extra field:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `followUpTo` | string (UUID) | No | The `id` of the original dispatch whose session should be resumed. |
| `force` | boolean | No (default `false`) | Override the consumer's active-session guard so a wedged/sleeping session is resumed instead of being rejected by the busy-session check. Only meaningful with `followUpTo`. |

When set, `prompt` is delivered as a follow-up instruction to the session that handled
the original dispatch. The dispatch store records and forwards `followUpTo` verbatim —
it owns no session identity or liveness; the **consumer** maps `followUpTo` back to its
live session (the dispatch runner keys this off the `id` it received from
`POST /take/:itemId`).

**Rules and constraints:**

- **cli/web only.** Follow-ups are rejected (`400`) for `dash`/`local` targets — only
  CLI and web consumers run resumable sessions. Omit `target` (defaults to `cli`) or set
  it to `web`.
- **Same workspace.** A follow-up must be dispatched to the same workspace as the
  original; cross-workspace resume is undefined.
- **Optional and validated.** `followUpTo` must be a well-formed UUID when present; it is
  otherwise omitted. The store does **not** verify the referenced item still exists.
- **The session can be gone.** Consumers reap terminal sessions, so the target may no
  longer be live. When it cannot resume, the consumer posts terminal
  `[failed] no live session to resume` feedback and the item leaves the queue — surface
  this like any other failed dispatch rather than assuming success.
- **`force` overrides the active-session guard.** A normal follow-up is refused when the
  target session is still busy in an active phase (the consumer's liveness gate guards
  against colliding with a running process). Set `force: true` to bypass that guard and
  resume anyway — it asserts the prior process is effectively dead (wedged on Claude infra
  wobble, or parked in a long `sleep`). It is only meaningful alongside a verb that has a
  guard for it to override — `followUpTo`, an `abort`, or (LIN-1656) an issue-scoped fresh
  dispatch, where it is the operator hatch past the duplicate guard; with none of the three
  it is rejected (`400`). The consumer reads it as `item.force` off the polled/claimed item.
  (Liveness contract: LIN-546; API plumbing: LIN-559.)

**Sending a follow-up** (dispatch a custom item, then a second referencing its `id`):

```bash
# 1. Dispatch the original
ORIG=$(curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "Implement the thing", "target": "cli"}' | jq -r .id)

# 2. Dispatch a follow-up to that session
curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"prompt\": \"Now confirm CI is green and report the run URL\", \"followUpTo\": \"$ORIG\"}"

# 2b. Or force-resume a session that is wedged/sleeping (bypasses the busy-session guard)
curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"prompt\": \"Pick this back up\", \"followUpTo\": \"$ORIG\", \"force\": true}"
```

Step 1 is a **fresh** dispatch, so — if it carries an `issueIdentifier` — it can be refused
`409 DUPLICATE_DISPATCH` when this workspace already dispatched that issue + `kind` in the
last 5 minutes (LIN-1656; see the [proxy API reference](proxy-integration.md#enqueue-a-dispatch) for the
body and what to do with it — adopt the returned `id` and watch that dispatch). Step 2 carries
a `followUpTo`, so it is **never** refused by that guard: a follow-up *is* the intended second
dispatch. The example above passes no `issueIdentifier` at all, so neither call can be refused.

A fresh, issue-bearing dispatch stamped with a `sessionId` can additionally be refused `409
BUDGET_EXHAUSTED` when that `sessionId` names an Autopilot run launched with `maxTasks`
(LIN-1751) and this dispatch would be that run's `maxTasks + 1`th **distinct** task — see the
[proxy API reference](proxy-integration.md#enqueue-a-dispatch) for the response body and what to
do with it. `followUpTo`/`abort` dispatches, and any dispatch with no resolvable `sessionId`,
are never refused by it.

**Sending a note to a running autopilot.** A note is a message, not a run. Send it as a
follow-up whose `followUpTo` is the autopilot's own dispatch `id` — its kickoff row, never the
`id` of an earlier note — with `queueIfBusy: true` so it waits until the session is free:

```json
{ "prompt": "Also check the staging deploy before you wrap up.", "followUpTo": "<the autopilot's kickoff id>", "queueIfBusy": true }
```

Leave `kind` out, or pass any kind. A follow-up is delivered into a session that already holds
its id, so it never mints a session id of its own: `kind: "autopilot"` on a follow-up is stored
but does not start a run. Do not paste a session id into the note. The autopilot keeps the id
its kickoff gave it, and no follow-up row carries a new one, so the workers it spawns still wake
back to it.

## Aborting a session

An **abort** asks the consumer to cancel/close an existing session instead of running a
prompt. It is an ordinary queue item that carries two extra fields and **no** `prompt`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `abort` | boolean | No (default `false`) | When `true`, this item is an abort request, not a prompt. |
| `abortTo` | string (UUID) | Yes, when `abort` is `true` | The `id` of the dispatch whose session should be cancelled. |

When set, the consumer maps `abortTo` back to its live session and flips it to a terminal
cancelled state (closing the host window where applicable). The dispatch store records
and forwards `abort`/`abortTo` verbatim — it owns no session identity or liveness; the
**consumer** resolves the target.

**Rules and constraints (note the contrast with `followUpTo`):**

- **No prompt required.** An abort carries no prompt; `prompt` is optional and ignored.
  `abortTo` is required and must be a well-formed UUID.
- **The abort item's OWN target governs eligibility.** The abort item is itself polled
  like any other dispatch, so its **own** `target` must be poll-eligible (`cli`, `web`,
  or `dash`; defaults to `cli`). This is **independent of the substrate of the session
  being aborted** — you can abort a `dash` session with a `cli` abort item. Unlike
  `followUpTo`, there is **no** `cli`/`web`-only restriction; `local` is rejected because
  Harbour OS spawns server-side and is never polled.
- **Mutually exclusive with `followUpTo`.** An item carrying both `abort` and `followUpTo`
  is rejected (`400`) — resume and cancel are opposite verbs.
- **The session can be gone.** As with follow-ups, the target may no longer be live; the
  store does **not** verify the referenced dispatch exists. The consumer owns liveness.

**Sending an abort** (dispatch a task, then abort its session by `id`):

```bash
# 1. Dispatch the original
ORIG=$(curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "Implement the thing", "target": "cli"}' | jq -r .id)

# 2. Abort that session (no prompt needed)
curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"abort\": true, \"abortTo\": \"$ORIG\"}"
```

### A stopped run stays stopped (LIN-4080)

A run is **stopped** once an abort reaches it (a plain abort, a cascade abort, or a workspace halt sweep that lands `[aborted]` on the run). Harbour then keeps it stopped:

- **Nothing new joins it.** A non-abort dispatch whose `sessionId` or `followUpTo` names a stopped run is refused `409 RUN_STOPPED`. `force: true` does not bypass that for an agent or a proxy token. Start a new run instead. Abort rows and fresh dispatches with neither field are unaffected, and a workspace halt does not refuse admission.
- **A person may resume it, deliberately.** Ruling `human-force-only` (LIN-4080): a **person's** forced reply into a stopped run is admitted, and its row is stamped `personOriginated: true`. "A person" means two things and nothing else. The first is the signed-in reply box (the Dispatch and Home reply, `POST /workspace/:urlKey/api/dispatch`). The second is a Task Chat message the person sent: its `send_follow_up` counts only in the turn that message started, which the route marks with a server-side indication (`personTurn`, LIN-4080). A propose or run-scoped Task Chat turn never reaches the factory, so it never counts. The Flight Companion, `ci-wake-sweep`, orchestrator dispatches and every proxy-token caller stay refused, `force` or not. A `sessionId` (join) and a `kind: wake` row are never admitted. The consumer half, which only lets a `personOriginated` follow-up past a CANCELLED session, is LIN-4082.
- **Nothing is adopted from it.** The duplicate-dispatch check never hands back a row whose orchestrator run is stopped, so a new run is admitted as its own row.
- **Its children's terminals do not wake it.** No wake is minted to a stopped parent. A live parent still receives its children's `[aborted]` and `[done]` wakes. A workspace halt of `stop` (never `pause`) blocks wake minting only, and an unreadable halt counts as not halted.
- **Its queued wakes are cancelled, once the stop lands.** When the `[aborted]` marker lands (on the abort row, or on the run's own row for a halt sweep), each queued wake addressed to the run is removed and archived as `cancelled`. Cancellation is **not** done at enqueue: a `[skipped]` abort is a live, human-continued session whose wakes cannot be restored once cancelled. So a queued wake to the target stays queued until the `[aborted]` lands. The consumer rejects a follow-up to a cancelled session at delivery (LIN-4079), which bounds that window.
- **A `[skipped]` abort does not stop the run.** It means the session is human-continued and still live.

### Cascade close (closing a session subtree)

A plain abort closes exactly one session. A **cascade** closes a whole session subtree in
one call — the root session **plus** every worker and child-autopilot descended from it.
It is a boolean modifier on an abort:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cascade` | boolean | No (default `false`) | When `true`, `abortTo` names the **root** session of a subtree. Harbour deterministically walks the descendant `sessionId`-tree and emits one ordinary abort per discovered session. Requires `abort: true`; mutually exclusive with `force`. |

Harbour owns the walk (the lineage lives only in its store); the **consumer** still executes
each cancel exactly as for a plain single abort. A cascade request returns the expanded set
rather than a single queued item:

```json
{ "success": true, "cascade": true,
  "closed": [ { "id": "<abort-item-id>", "abortTo": "<session-id>", "target": "cli" }, ... ],
  "count": 3 }
```

**Rules and constraints:**

- **`abort` is required.** `cascade: true` without `abort: true` is rejected (`400`). The
  root's own `abortTo` must be a well-formed UUID like any abort.
- **The emitted aborts are ordinary and plain.** Each carries `abort`/`abortTo` and the
  inherited `target`, but **no** `prompt`, **no** `sessionId`, and **no** `force` — so a
  consumer that only understands single aborts handles them unchanged.
- **Human-continued sessions are skipped, not closed.** When a plain cascade abort targets a
  session a human has continued, the consumer must **refuse** the cancel and post a distinct
  terminal-benign marker `[skipped] human-continued session <id> (<phase>).` instead of
  `[aborted]`. A `[skipped]` is terminal but benign: the session is still live — do **not**
  retry it, do **not** treat it as `[aborted]`, and do **not** wake an up-chain parent.
- **`force` is the deliberate override, and only on a single abort.** To close a
  human-continued session on purpose, send a **single** targeted abort with `force: true`
  (not a cascade). `force` + `cascade` together is rejected (`400`) — a cascade always emits
  plain, unforced aborts.
- **Idempotent.** Aborting an already-terminal/reaped session is a safe no-op; re-issuing a
  cascade re-emits harmless aborts.

```bash
# Close a whole autopilot session subtree by its ROOT session id.
curl -s -X POST "$BASE/api/proxy/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"abort\": true, \"abortTo\": \"$ROOT_SESSION_ID\", \"cascade\": true}"
```

> **Mechanism only (not yet auto-triggered).** This capability ships available but INERT:
> no autopilot disposition issues a cascade at end-of-run yet — that end-of-run trigger is a
> separate, human-gated step. A consumer/operator can call it explicitly today.

## Autopilot sessions

An autopilot run is a single orchestrator dispatch that fans out many **worker**
dispatches (one per task it works). Because a run that descends into an epic or spawns
new issues via `breakdown` spreads its workers across many `issueIdentifier`s, the
workers cannot be regrouped into one run by issue alone. `sessionId` carries that link:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sessionId` | string (opaque) | No | The `id` of the autopilot dispatch that spawned this worker, or any opaque grouping key. |

The autopilot stamps its own dispatch id as `sessionId` on every worker it dispatches;
the dashboard then reconstructs the run as one **session** (the autopilot dispatch plus
all dispatches sharing its `sessionId`). The store records and forwards `sessionId`
verbatim — it owns no grouping logic.

**Rules and constraints (note the contrast with `followUpTo`):**

- **Any target.** Unlike `followUpTo`, `sessionId` has **no** `cli`/`web` restriction —
  a session groups workers regardless of target.
- **Optional, and an opaque string — not a UUID** (LIN-1118). Any non-empty string of up
  to **128 characters** with no control characters is accepted, so a deterministic,
  readable id like `LIN-1117-autopilot-standalone-2026-07-07` is as valid as a UUID and
  far easier to trace through logs. `__meta__` is **reserved** (it collides with the
  observation store's backfill marker). Existing UUID values remain valid — this is a
  relaxation, not a migration. The store does **not** verify the referenced autopilot
  dispatch exists.
- **Independent of `followUpTo`.** The two are orthogonal: a worker may both resume a
  session (`followUpTo`) and belong to an autopilot run (`sessionId`).
- **A `sessionId` that is not a real dispatch id cannot receive an up-chain wake.** The
  `subscription` edge below wakes a parent by re-dispatching to the parent's `sessionId`
  as a follow-up target, which only resolves when that value *is* a live dispatch id. A
  synthetic or composite `sessionId` still groups perfectly, but an `everything`
  subscription pointed at one dead-ends at the runner (`[failed] no live session to
  resume`). Use a real dispatch id when you want the wake; use whatever you like when you
  only want the grouping.

## Completion hold (`waitForFollowUps`)

`waitForFollowUps` is an **opt-in completion hold**, distinct from `followUpTo`: it is set
on the *original* dispatch (not a later one) to tell the consumer how that session should
behave when its work completes.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `waitForFollowUps` | boolean | No | When `true`, hold the session open at completion to receive in-session follow-ups (beats) instead of finalizing. Default `false`. |

The dispatch store records and forwards `waitForFollowUps` verbatim — it owns no behaviour;
the **consumer/runner** owns the hold. The flag exists so the *launcher*, which knows the
session's role, can choose at dispatch time:

- **Set `true` for a worker** you intend to keep feeding follow-ups in-session — it holds at
  completion and takes the next beat without a cold restart, keeping its context.
- **Leave it `false` (omit) for an orchestrator / sub-orchestrator** — a producer that runs
  its own loop must finalize normally and stay free to watch. Holding a producer open leaves
  it non-terminal and can deadlock (a producer waiting on a follow-up to itself while its
  worker waits to be fed, neither terminal so no watch fires). Unflagged, a stalled producer
  goes terminal and its driver can resume it.

**Rules and constraints:**

- **cli/web only.** Resumable in-session holds apply to CLI and web consumers; `dash`/`local`
  consumers ignore the flag.
- **Boolean and validated.** `waitForFollowUps` must be a boolean when present (`400`
  otherwise); any non-`true` value stores as the default `false`.
- **Pairs with the watch.** A held worker stays healthy only if its next beat arrives inside
  its hold budget — keep the long-poll on the dispatch watch live so beats are delivered
  promptly; an unflagged producer instead relies on the ordinary async-wait/watch path.

## Execution model (`model`)

`model` lets a dispatch specify **which model the consumer/runner should use to *run* the
prompt** — the value it passes to its own agent CLI (e.g. `claude --model`). It is optional
and nullable. Omit it (or send `null`) and the proxy lanes fill it from the workspace's dispatch
defaults before the runner sees it (see the proxy-lane bullet below); with
no defaults configured it stays `null` and the consumer's own default applies (e.g. Opus).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `model` | string | No | Execution model, OpenRouter `provider/model` convention (e.g. `"anthropic/claude-opus-4.8"`). Omitted or `null` ⇒ filled from workspace dispatch defaults (proxy lanes); still `null` ⇒ consumer default. |

**Execution model ≠ generation model.** This is the model that *runs* the dispatched work,
**not** the server-side model that *writes* prompts (recommendation / recap / brief). They
live in different namespaces — do not confuse the dispatch `model` with the recommendation
engine's model list.

- **Wire convention: OpenRouter IDs.** Use `provider/model` identifiers like
  `anthropic/claude-opus-4.8` or `openai/gpt-5.4-mini` — the same convention the
  recommendation engine uses internally. This gives the field a documented, consistent shape.
- **Opaque at the server boundary.** The dispatch store records and forwards `model`
  verbatim. Validation is deliberately **loose** — a string within the length limit and free
  of dangerous control characters. The server does **not** enforce a model registry, because
  consumers may support models the server never enumerates.
- **Translation lives in the consumer.** OpenRouter-native runners accept these IDs directly
  (pass-through). Claude Code is the outlier and maps e.g. `anthropic/claude-opus-4.8` →
  `--model opus` itself. Keep agent-specific translation in the runner so the wire format
  stays agent-agnostic.
- **Inert until the runner reads it.** A server-side `model` is a no-op until the (external)
  consumer reads `item.model` and passes it to its CLI; a `null` value preserves today's
  default behaviour, so existing runners are unaffected. Context-window variants
  (e.g. Opus vs Opus 1m) are a consumer-vocabulary concern expressible as distinct IDs — no
  schema change.

- **Proxy-lane fill (LIN-3866).** On `POST /api/proxy/dispatch` and
  `POST /api/proxy/recommend-and-dispatch`, a blank `model` is filled server-side in this
  order: the explicit value, then the workspace's dispatch defaults, then `null`. `model` has
  no anchor-inheritance tier, so a `followUpTo` does not take the anchor's model. The one
  anchor-derived source is the anchor's frozen preset snapshot, which is stamped only on
  `autopilot` dispatches. The session lane (`POST /api/dispatch`) resolves `model` the same
  way, so unlike `harness` it does not differ between lanes.

Both dispatch write verbs accept `model`: `POST /api/dispatch` (user/UI) and, on the proxy,
`POST /api/proxy/dispatch` and `POST /api/proxy/recommend-and-dispatch`. Setting it per task
is how an orchestrator routes cheaper models where they suffice (e.g. Sonnet for
implementation, Opus for review).

## Harness (`harness`)

`harness` lets a dispatch specify **which harness the consumer/runner should use to *run* the
prompt** — e.g. `"claude-code"` (the default in Simple Dispatcher today) or `"opencode"`
(which can run any OpenRouter-backed model). It is optional and nullable. Omit it (or send `null`)
and Harbour fills it server-side: on the proxy lanes the fill ends at `claude-code`, while the
session lane stops at the workspace defaults. See the proxy-lane bullet below.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `harness` | string | No | Execution harness, e.g. `"claude-code"`, `"opencode"`. Omitted or `null` ⇒ filled server-side (see below); a `null` that survives the fill ⇒ consumer default. |

- **Opaque at the server boundary, same rigor as `model`.** The dispatch store records and
  forwards `harness` verbatim. Validation is the same loose opaque-string check used for
  `model` — a string within the length limit and free of dangerous control characters — via
  the shared `validateOpaqueDispatchField` helper both fields route through. The server does
  **not** enforce a harness registry; the consumer owns which harnesses it actually supports.
- **Pairs with `model`.** A harness typically determines which models are even reachable —
  e.g. `harness: "opencode"` combined with `model: "openrouter/<provider-model>"` runs a
  specific OpenRouter-backed model through the OpenCode harness instead of the default
  Claude Code harness:
  ```json
  {
    "prompt": "...",
    "harness": "opencode",
    "model": "openrouter/anthropic/claude-opus-4.8"
  }
  ```
- **Harbour-side default tier (LIN-1094).** Harbour resolves a blank incoming `model`/
  `harness` against workspace-configured dispatch defaults (Settings → Dispatch defaults)
  before the item ever reaches the queue: a per-prompt-`kind` override wins, then the
  workspace-wide default, then `null` — each field resolved independently. Which tiers run
  after that differs by lane: see the proxy-lane bullet below. The consumer's own
  payload → per-workspace-default → global-default precedence chain still applies on top of
  whatever value Harbour hands it (including `null`) — the two tiers compose rather than
  conflict.
- **Proxy-lane fill (LIN-3866).** On `POST /api/proxy/dispatch` and
  `POST /api/proxy/recommend-and-dispatch`, a blank `harness` is filled server-side in this
  order: the explicit value; then, on a `followUpTo` to an `autopilot` anchor, the anchor's
  frozen preset snapshot; then, on any `followUpTo`, the anchor's harness, so a resume runs on
  the harness of the session it resumes; then the workspace's dispatch defaults; then
  `"claude-code"`. The session lane (`POST /api/dispatch`) stops after the workspace defaults:
  a blank harness there stays `null` and the consumer's own default applies, because the
  dispatch page's blank choice is an explicit escape hatch. The two lanes therefore do not
  resolve `harness` the same way.
- **Inert until the runner reads it.** A server-side `harness` is a no-op until the (external)
  consumer reads `item.harness` and routes the prompt accordingly; a `null` value preserves
  today's default behaviour, so existing runners are unaffected.

Both dispatch write verbs accept `harness`, mirroring `model`: `POST /api/dispatch` (user/UI)
and, on the proxy, `POST /api/proxy/dispatch` and `POST /api/proxy/recommend-and-dispatch`.

## Terminal (`terminal`)

`terminal` lets a dispatch specify **which terminal-emulator driver the consumer/runner should
launch the session in** — e.g. `"terminal"` (Terminal.app), `"iterm"`, `"kitty"`, or `"tmux"`
(the headless driver). It is optional and nullable; omit it (or send `null`) to keep the
consumer's own configured driver. See LIN-2452.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `terminal` | string | No | Terminal-emulator driver name, e.g. `"terminal"`, `"iterm"`, `"kitty"`, `"tmux"`. `null`/omitted ⇒ consumer default. |

- **Opaque at the server boundary, same rigor as `harness`.** The dispatch store records and
  forwards `terminal` verbatim. Validation is the same loose opaque-string check used for
  `model`/`harness` — a string within the length limit and free of dangerous control
  characters — via the shared `validateOpaqueDispatchField` helper. The server does **not**
  enforce a driver registry; the consumer owns which drivers it actually supports, how it
  validates the name, and what it falls back to.
- **No Harbour-side default tier.** Unlike `model`/`harness`, Harbour never resolves a blank
  `terminal` against workspace dispatch defaults, presets, or a follow-up's anchor — it is a
  pure payload passthrough. A blank/omitted value is stored and forwarded as `null`, and the
  runner's own precedence (per-dispatch override → its global `SD_TERMINAL`-style default)
  applies from there.
- **Inert until the runner reads it.** A server-side `terminal` is a no-op until the (external)
  consumer reads `item.terminal` and selects a driver accordingly; a `null` value preserves
  today's default behaviour, so existing runners are unaffected.

`terminal` is accepted on the two main dispatch write verbs: `POST /api/dispatch` (user/UI) and
`POST /api/proxy/dispatch`.

## Effort (`effort`)

`effort` lets a dispatch specify **the effort level the consumer/runner should pass to its own
CLI** to run the prompt — e.g. `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"` (Claude
Code's `--effort` vocabulary today). It is optional and nullable. Omit it (or send `null`) and
Harbour fills it from the workspace's dispatch defaults before the consumer's own
default/precedence chain applies (see the default-tier bullet below). See LIN-2615.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `effort` | string | No | Effort level, e.g. `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`. Omitted or `null` ⇒ filled from workspace dispatch defaults; still `null` ⇒ consumer default/precedence chain. |

- **Opaque at the server boundary, same rigor as `model`/`harness`/`terminal`.** The dispatch
  store records and forwards `effort` verbatim. Validation is the same loose opaque-string
  check — a string within the length limit and free of dangerous control characters — via the
  shared `validateOpaqueDispatchField` helper every one of these fields routes through.
- **Fail-soft, never a 400.** The server does **not** enforce an effort registry: an
  out-of-set, non-empty value (anything outside `low`/`medium`/`high`/`xhigh`/`max`) is
  accepted and merely logs a server-side warning — the same posture Claude Code itself takes
  toward an unrecognized `--effort`, so Harbour never rejects a request the consumer would
  have run anyway.
- **Harbour-side default tier, mirroring `model` (not `terminal`'s pure passthrough).**
  Harbour resolves a blank incoming `effort` against the same unified per-field precedence
  `model`/`harness` use: explicit incoming value → selected dispatch preset (per-`kind`, then
  preset-wide) → an inherited follow-up anchor's frozen preset config → workspace-configured
  dispatch defaults (Settings → Dispatch defaults; per-`kind`, then workspace-wide) → `null`.
  Like `model`, the resolution is **row-atomic** against whichever harness is already in
  force (LIN-1694): a source row scoped to a *different* harness does not donate its `effort`
  to the current dispatch. Unlike `harness`, there is **no** separate anchor-inheritance tier
  for `effort` — it mirrors `model`'s shape exactly, not `harness`'s extra follow-up step.
- **Inert until the runner reads it.** A server-side `effort` is a no-op until the (external)
  consumer reads `item.effort` and passes it along; a `null` value preserves today's default
  behaviour, so existing runners are unaffected.
- **Surfaces on `/cost`.** When a runner reports its usage back (per-request records since LIN-4203; the
  legacy `[usage]` feedback entry carried `effort` and is still read from old rows), it is parsed alongside `model`/`harness` and surfaced per worker session
  on `GET /api/proxy/issues/:identifier/cost` (`workerSessions[].effort`), next to a derived
  `workerSessions[].durationMs` for that session. As with everything else on this field, an
  absent value reads `null`, never an error.

`effort` is accepted on every dispatch write verb: `POST /api/dispatch` (user/UI),
`POST /api/proxy/dispatch`, `POST /api/proxy/recommend-and-dispatch`, and
`POST /api/proxy/autopilot/kickoff`. Kickoff only ever creates the *orchestrator* row — a
child dispatched later by that running orchestrator (`POST /api/proxy/dispatch`) resolves its
own `effort` independently through the same per-`kind` chain above, plus ordinary
`presetConfig` inheritance from its anchor; kickoff introduces no separate fan-out mechanism.

## Dispatch-time UI (model/harness)

Every user-facing surface that can dispatch a prompt exposes the same `model`/`harness`
controls (LIN-1096) — a harness select-or-custom pair plus a free-text model input — so a
one-off override doesn't require a trip through Settings first: the Dispatch page, the
dashboard tree's per-task Dispatch disclosure, the shared prompt-compose section (Swipe). Leaving both fields blank omits them from the
payload entirely, so the Harbour-side default tier above (and then the consumer's own
defaulting) applies exactly as if the fields were never shown. Where a workspace-wide
default is already resolved server-side (currently: the Dispatch page), the controls'
placeholder text names it, so blank visibly means "inherit" rather than "no opinion". The
session follow-up reply box and Collective's fan-out carry no dedicated control — they
inherit the same server-side default resolution automatically.

## Target Routing

Each dispatch item has a `target` field indicating which type of consumer should process it:

| Target | Description |
|--------|-------------|
| `cli` | Default. Intended for CLI-based consumers (e.g., Claude Code) |
| `web` | Intended for web-based consumers (e.g., Claude on the Web) |
| `dash` | Intended for dashboard-based consumers (e.g., Dash agent) |
| `local` | Spawns a local Harbour OS Claude session on the server host. Localhost-only: a `local` dispatch from a non-localhost request is rejected with `400`. A workspace halt (see [Workspace halt](#workspace-halt-halt-optional-lin-2994)) travels only on the poll, so it never reaches a `local` session — this exclusion is deliberate (LIN-2994) |

> **Proxy consumers cannot use `local`.** The four targets above are the dispatch consumer API's full set, but the [Workspace API Proxy](proxy-integration.md) twin (`POST /api/proxy/dispatch`) explicitly bars `local` — proxy-issued dispatches may only target `cli`/`web`/`dash`. Keep this asymmetry in mind when porting a flow between the two surfaces.

The UI provides a grouped button bar: **Dispatch: [cli] [web] [dash] [copy]**
- **"cli"** — sends with `target: "cli"`
- **"web"** — sends with `target: "web"`
- **"dash"** — sends with `target: "dash"`
- **"copy"** — copies prompt to clipboard (no dispatch)

Consumers should filter poll results by target to only process items intended for them:

```javascript
const { items } = await pollRes.json();
const myItems = items.filter(item => item.target === 'cli'); // or 'web', 'dash'
```

Items without a `target` field default to `"cli"` for backward compatibility.

## Repo Override (runner folder override)

The `repo` field on a dispatch overrides which checkout the consumer works in. It is
an opaque string, stored **verbatim** (max 1000 chars, no control characters), and
forwarded blindly. `null` (or omitted) runs in the consumer's default folder.

**Harbour no longer validates or normalizes it.** The project `repo=` feature (and the
workspace repo inventory that fed its guard) was retired in LIN-3333; there is no
workspace repo list on the Harbour side any more. The consumer is the authority on
resolution: simple-dispatcher, the reference consumer, resolves `repo` only against the
folder basenames of its own configured workspaces (never a URL), and terminally rejects
a `repo` it cannot resolve with a `[failed]` marker naming it
(`[failed] Unknown repo "…": no configured workspace has a matching folder basename`).
When in doubt, omit `repo`.

## Task Kind

Each dispatch item carries a `kind` — a stable, machine-readable classification of
*what sort of task* it is. Watchers (e.g. an orchestrator following a task across
dispatches) read `kind` directly instead of inferring the task type from `promptName`
(a free-form display name) or the prompt body.

The vocabulary is **not** a fixed literal list — it is `DISPATCH_KINDS`, derived in
`lib/prompt-templates.js` from the prompt-template keys the system already owns plus a
neutral `custom` fallback (and a few meta-kinds). Treat `lib/prompt-templates.js` as the
source of truth rather than hard-coding the set; the server validates against
`DISPATCH_KINDS` and a rejected value reports the current list in its `400` message.

- **Optional on dispatch.** Callers may pass an explicit `kind`; it must be one of
  `DISPATCH_KINDS` or the request is rejected with `400` (the error message lists the
  accepted values).
- **Derived when omitted.** If `kind` is not supplied it is derived from `promptName`
  (matching the template key or its display name, case-insensitive) — e.g. `promptName`
  `"implement"` → `kind` `"implementation"`, `"code review"` → `"code-review"`.
- **Falls back to `"custom"`** for freeform prompts that don't map to a template.

This is the same vocabulary the Pipeline view uses for a Loop's `stage`.

## Error Handling

| Status | Error | Description |
|--------|-------|-------------|
| 401 | `Missing or invalid Authorization header` | No Bearer token provided. `code: "DISPATCH_TOKEN_INVALID"`, `retryable: false` |
| 401 | `Empty token` | Token value is empty. `code: "DISPATCH_TOKEN_INVALID"`, `retryable: false` |
| 401 | `Invalid or expired token` | Token doesn't exist, expired (tokens minted since LIN-3618 last 90 days) or was revoked. `code: "DISPATCH_TOKEN_INVALID"`, `retryable: false`: the credential is dead, mint a new one |
| 503 | `Token check unavailable` | Harbour could not reach its token store, so it could not tell whether the token is good (LIN-3699). `code: "DISPATCH_TOKEN_STORE_UNAVAILABLE"`, `category: "upstream"`, `retryable: true`: **not** a rejection; back off and retry with the same token |
| 503 | `Dispatch store unavailable` | Harbour's dispatch store (its database) failed while serving the request: poll, take, feedback, delete, trim, history, count, the status read and the broker-token re-mint all answer it (LIN-3805). `code: "DISPATCH_STORE_UNAVAILABLE"`, `category: "upstream"`, `retryable: true`: **not** "item gone", **not** an auth failure and **not** an empty queue; back off and retry the same request. A `take` that hits it leaves the item queued (an archive fault puts the claimed row back), so the retry can still claim it. On a long-poll that has already sent its keepalive headers the reply is `200` with `statusCode: 503` in the body, the documented keepalive form |
| 400 | `Invalid item ID format` | Item ID is not a valid UUID |
| 404 | `Item not found or already taken` | Item genuinely doesn't exist, expired, or was claimed (never a store fault, which is the `503` above) |
| 404 | `Item not found or feedback not allowed` | Item genuinely doesn't exist, not taken, or wrong token (never a store fault) |
| 429 | `Too many feedback requests` | Rate limit exceeded (~100/min) |
| 500 | `Failed to poll dispatch queue` | Server error |

## Building a Consumer

### Basic Polling Loop (Node.js)

```javascript
const POLL_INTERVAL = 5000; // 5 seconds
const API_BASE = 'https://your-instance.com';
const TOKEN = process.env.DISPATCH_TOKEN;

async function pollAndProcess() {
  try {
    // Poll for available items
    const pollRes = await fetch(`${API_BASE}/api/dispatch/poll`, {
      headers: { 'Authorization': `Bearer ${TOKEN}` }
    });

    if (!pollRes.ok) {
      console.error('Poll failed:', pollRes.status);
      return;
    }

    const { items } = await pollRes.json();

    for (const item of items) {
      // Attempt to take the item atomically
      const takeRes = await fetch(`${API_BASE}/api/dispatch/take/${item.id}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${TOKEN}` }
      });

      if (takeRes.status === 404) {
        // Already taken by another consumer
        continue;
      }

      if (!takeRes.ok) {
        console.error('Take failed:', takeRes.status);
        continue;
      }

      const { item: claimed, dispatchId } = await takeRes.json();

      // Process the claimed item. Pass dispatchId through to processPrompt
      // if you also write foreman status entries — see "Forwarding dispatchId
      // to foreman status" above.
      await processPrompt(claimed, dispatchId);
    }
  } catch (err) {
    console.error('Consumer error:', err);
  }
}

async function processPrompt(item) {
  console.log(`Processing: ${item.promptName} (${item.issueIdentifier || 'no issue'})`);
  console.log(`Prompt: ${item.prompt}`);

  // Post feedback to report progress
  await fetch(`${API_BASE}/api/dispatch/feedback/${item.id}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ message: 'Working on it...' })
  });

  // Your processing logic here
  const result = await doWork(item);

  // Post completion feedback with a link
  await fetch(`${API_BASE}/api/dispatch/feedback/${item.id}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: 'Created pull request',
      url: result.prUrl,
      urlLabel: `PR #${result.prNumber}`
    })
  });
}

// Start polling loop
setInterval(pollAndProcess, POLL_INTERVAL);
pollAndProcess(); // Initial poll
```

### Bash/curl Consumer

```bash
#!/bin/bash
TOKEN="your-token-here"
API_BASE="https://your-instance.com"

while true; do
  # Poll for items
  ITEMS=$(curl -s -H "Authorization: Bearer $TOKEN" "$API_BASE/api/dispatch/poll")

  # Extract item IDs (requires jq)
  for ID in $(echo "$ITEMS" | jq -r '.items[].id'); do
    # Attempt to take
    RESULT=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" \
      "$API_BASE/api/dispatch/take/$ID")

    if echo "$RESULT" | jq -e '.item' > /dev/null 2>&1; then
      PROMPT=$(echo "$RESULT" | jq -r '.item.prompt')
      ISSUE=$(echo "$RESULT" | jq -r '.item.issueIdentifier // "no-issue"')
      echo "Processing $ISSUE: $PROMPT"
      # Your processing here
    fi
  done

  sleep 5
done
```

## Best Practices

1. **Always use `take` for processing** - Don't process items based on `poll` results alone; another consumer may claim them first.

2. **Handle 404 gracefully** - A 404 on `take` means the item was already claimed. This is expected in multi-consumer setups. A `503` with `code: "DISPATCH_STORE_UNAVAILABLE"` is different: Harbour's own store failed, nothing is known about the item, and the request is safe to retry (LIN-3805). Do not treat a `4xx` other than `408`/`429` as final for a store fault: the store never answers one. A retried feedback post whose first attempt already landed may add a duplicate entry (retry-safety is a separate follow-up).

3. **Implement exponential backoff** - If you receive repeated errors, back off to avoid overwhelming the server.

   **Tell a `401` from a `503` on every authenticated route (LIN-3699).** A `401` with `code: "DISPATCH_TOKEN_INVALID"` and `retryable: false` means the token itself was rejected (unknown, expired, revoked): stop polling and mint a new token, since retrying cannot help. A `503` with `code: "DISPATCH_TOKEN_STORE_UNAVAILABLE"` and `retryable: true` means Harbour's token store failed while checking it: the token may be perfectly good, so keep it and retry with backoff. Do not treat a `503` as a dead credential.

4. **Log the item ID** - Always log the item ID when processing for debugging and auditing.

5. **Respect TTL** - Items expire after 24 hours. Don't cache poll results for extended periods.

6. **Secure your token** - Store tokens in environment variables or secret management systems, never in code.

## Token Security

- Tokens have 256 bits of entropy (cryptographically secure)
- Only the SHA-256 hash is stored server-side
- New tokens expire after 90 days (`expiresAt`, enforced at validate time; older rows keep working until expired or revoked) and can be revoked; removing a workspace revokes the tokens the removing account made for it
- Each token is scoped to a single workspace
- Validation hashes the presented token and looks the hash up in the database (an exact-match query). There is no constant-time string compare — timing is a non-concern because the lookup keys off the hash, not a byte-by-byte comparison of the raw token

## Rate Limits

Some endpoints are rate-limited per IP: feedback (`POST /api/dispatch/feedback/:itemId`) is
capped at 100 requests/minute, and the user-facing queue and token-creation endpoints have
their own limits. The consumer poll/take endpoints are not currently rate-limited, but
consumers should still:
- Poll at reasonable intervals (5-30 seconds recommended)
- Avoid aggressive retry loops on errors
- Consider implementing circuit breakers for resilience
