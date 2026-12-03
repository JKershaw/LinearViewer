# Runs and steps

Scope: the words Harbour uses for work an agent does, the states each level can be in, and the one rule that
decides them (LIN-4617, written by its first piece, LIN-4620). Every surface that says whether something is
finished (the proxy API, the Dispatch page, the run, task, Home and Runs pages, the Live console, the observer,
the ticket closer, the KPIs and the records) reads this rule; none decides it on its own.

## The levels

A person thinks in tasks, runs and steps. Nobody thinks in rows.

| Level | What it is | Its id |
|---|---|---|
| **delivery** | One dispatch row: a prompt delivered to an agent. Internal; seen only when debugging. A wake, a follow-up note and a rework are each a delivery. | the row's `_id` |
| **step** | One agent session's work: a stage (survey, plan, build, review, close-out…) plus its leftover and its reworks. Every delivery taken into that session belongs to the step, wakes included. | `stepId` |
| **run** | What a person kicked off: a supervisor step (an autopilot) and the worker steps it dispatched. A run with no workers is one step. | `runId` |
| **task** | The ticket. It has runs. | the issue identifier |

Two more words:

- A **pass** is one stage's turn inside a step. It is what the records layer files under (the records kind `pass`
  and a credential's `passId`). A step that is reworked has more than one pass.
- **Reports-to** is the delivery whose step receives this delivery's wakes: for a worker, its supervisor's
  delivery. It is the row field `reportsTo`.

**"Session"** means only the agent's own process (a Claude Code or OpenCode session that a runner keeps
alive), or a person's signed-in web session. It no longer names a level: Simple Dispatcher's internal session code keeps
its name, and Harbour does not call a step or a run a session.

Two words a page uses on top of the levels:

- An **attempt** is one delivery as the task page lists it under its stage ("attempt 2"), with its step's state
  (`attemptStateOf`, `attemptFactsOf`, lib/task-page-loader.js and lib/task-state.js). A stage that was reworked has more
  than one attempt. The task page and Home call the attempts of stage kinds "runs" in their sentences ("Last run: …",
  "No runs yet.").
- A **segment** is one delivery drawn on a Runs page card's progress bar (`projectSegment`, routes/dashboard-feed.js).

What still says "session" on purpose, and why: CSS classes and `data-testid` hooks (`sess-*`, `session-*`,
`sessions-*`), which the page goldens, the E2E specs and `public/llms.txt` select by; the run page's assets
(`public/session.js`, `public/session.css`); stored collections and their modules (`observation-sessions`, the session
summary cache), whose names are stored data; the JSON routes under `/api/dashboard/` (`sessions`, `session-summary`,
`session-context`) and the in-flight view's `?view=sessions`; and the old run page URL `/observation/session/:id`, which
redirects.

## Which step a delivery belongs to

One function, `membership` in `lib/step-state.js`, reading a row's stored `stepId`:

1. An abort row (Home's Stop, `abort: true`) is never a member of any step. Its `[aborted]` is attributed to
   the delivery it targets (LIN-1261 F2).
2. A wake (`kind: 'wake'`) belongs to the step of its `followUpTo` target, resolved recursively. Since LIN-4620
   a wake is stamped with that step id when it is created (`_deliverWake`); a wake stored before then is
   backfilled once per boot after listen (`backfillWakeStepIds`, scheduled by `scheduleStepBackfills` in
   `server.js`), and until then is never trusted as fresh, so it is re-derived on every read. When the target is outside the rows read, a wake's own step id is used once it differs from the
   wake's own id (a tagged post reconciles it), else the `followUpTo` id.
3. Any other delivery: its step id, else the first feedback entry carrying one, else its own id.

A step is never keyed by the run id or the reports-to id, and a wake joins its supervisor's step, never a
worker's. That keeps sibling workers apart (LIN-1469 I1, LIN-1468: a sibling's `[done]` never ends another).

## The states

A step and a run are each in exactly one state at a time.

| State | Means | From |
|---|---|---|
| **queued** | Delivered, not yet picked up. | a row still in the queue (it has no step fields yet) |
| **working** | Picked up and not ended, or picked up again after an end. | a taken delivery with no later status event |
| **waiting on you** | The agent asked a person and stopped until they answer. | `[blocked]` |
| **parked** | The agent is waiting on something outside it (CI, a child run), not on a person. | `[pending]` |
| **done** | Ended and reported its result. | `[done]` |
| **failed** | Ended without its result. | `[failed]` |
| **stopped** | Ended by a person or by Harbour without an outcome of its own: aborted, closed with no outcome, never ran, or a quiet worker left behind by an ended run. | `[aborted]`, a closed stamp with no outcome, `cancelled`/`expired` |

The words a page shows come from `STATE_WORDS` (`lib/state-words.js`, re-exported by `lib/task-state.js`), never spelled per page:
`STEP_STATE_WORDS` (`lib/step-state.js`) maps each state to its word (waiting on you is `STATE_WORDS['needs-you']`).

### A step's state

`deriveStepState` in `lib/step-state.js`. Every delivery of a step stores the step's state and end, so a page that
reads any one of them reads the same answer. A delivery's `feedbackCount` stays its own (LIN-1470: its entries plus
its step siblings' step-tagged entries posted at or after its dispatch); the rule changed the state, not the count.

- The step's entries are every taken delivery's entries that are untagged or tagged with the step id; an entry
  tagged with another step speaks for that step, and a child agent's words never speak for the step (LIN-4559).
- The latest status event across the step's deliveries decides, but only if it is not older than the newest
  delivery picked up in the step. A delivery taken after an end means the step is working again: a rework after
  `[done]` is working, on every delivery of the step. A delivery is picked up at its `resolvedAt`, never earlier
  than its `dispatchedAt`.
- An abort is final (LIN-4080): nothing after it revives the step. An abort harvested from an abort row applies
  to the whole step, but only when it is not older than the step's last end (LIN-1261 F1).
- A `handed-on` stamp is not an end: it says the session moved on to a later delivery of the same step.
- A step closed with no outcome reads stopped: its newest delivery carries a stamp other than `handed-on` and no
  end decides. An older delivery's stamp does not close the step.
- Deliveries still queued have no step fields and read queued. Rows derived under an older rule carry an older
  rule version and are re-derived (at deploy, and by the read-time self-heal).

### A run's state

`deriveRunState` in `lib/step-state.js`. A run's state is its supervisor step's state, with two rules so that a
finished run never shows anything as running:

- A worker step that is unfinished and active in the last 15 minutes keeps the run working.
- An unfinished worker step that has been quiet for longer, under a run whose supervisor step has ended, reads
  stopped.

15 minutes (`RECENT_ACTIVITY_MS`) is the one notion of "recently active" (Simple Dispatcher posts at least every 10 minutes,
`HEARTBEAT_POST_CAP_MS`). It applies to unfinished steps only.

A step's last activity is `lastActivityAt` (`lib/step-state.js`): the latest pickup or entry across its deliveries that
is something the session did (`isActivityEntry`: a `[stalled?]` warning says the session is not active, and a
decision-lifecycle stamp is the store's metadata, so neither counts), or the value stored on a row
(`stepLastActivityAt`) when the row is read without its entries. `isRecentlyActive` and
`isQuiet` judge it against the clock: a finished step is neither, a queued step is neither, and an unfinished step with
no recorded activity is quiet. Since LIN-4621 every "is this still going" reader uses this one clock: it replaced the
Live console's 1h lane clock (a quiet unfinished lane now drops after 15 minutes) and the liveness detectors' own
15-minute constant, and through them the observer sweep, the ticket closer, the chat tool's active-runs list and the
fossil pass moved from 1h to 15 minutes too. The ticket closer, which acts on a quiet row, judges quiet from the step's
`lastActivityAt` (the `stepLastActivityAt` its `steps` read carries, `lib/ticket-close-closer.js`; LIN-4623), so a row
whose step posted anything in the last 15 minutes is left alone; the fossil pass's stamp needs 7 days of quiet, which the clock does not touch. The constant lives in the leaf `lib/recent-activity.js` (re-exported by
`lib/step-state.js`) so modules whose import graph is pinned small can read it.

## What every row stores

Every delivery stores its step's values, so a reader of any subset of a step's rows reads the same answer
(`lib/step-state.js`, written by `recomputeLineageRows`):

| Field | What it holds |
|---|---|
| `stepState` | the step's state (the table above) |
| `stepStatus`, `stepCompletedAt` | the step's status word on the wire and when it ended |
| `stepFeedbackCount` | the row's own count (LIN-1470) |
| `stepLastActivityAt` | the step's latest entry or take, for the run rule's 15-minute clock |
| `stepRuleVersion` | the `STEP_RULE_VERSION` the values were derived under |
| `stepBasis`, `stepStatusBasis` | the input counter and the counter the values were derived from (the compare-and-set) |

A row is fresh only when both its basis and its rule version are current. A row stored under an older rule (or none)
is never served as stored: the read-time self-heal re-derives it, and `backfillStepRuleVersion` re-derives every such
row once after a deploy. Bump `STEP_RULE_VERSION` whenever the rule changes what a row stores. A run's state is read
from these stored values (`runStatesOf`): no feedback and no extra read, given the run's root row.

## What the surfaces report

The proxy API (`GET /api/proxy/dispatch`, `GET /api/proxy/dispatch/:id`) and the Dispatch page's history read the
stored values through one store read, `stepViewsOf` (`lib/dispatch-store.js`): the page's rows healed, and every row
of their runs read in one batched query, so a run's state sees all its workers. Each row reports:

| Field | Meaning |
|---|---|
| `status` (proxy) / `outcome` (Dispatch page) | the status word, from the step's STORED state (`statusWordOf`); what `?status=` filters on |
| `stepState` | the step as shown in its run (`runStatesOf`): a quiet unfinished worker under an ended supervisor reads `stopped` |
| `runState` | the run's state; null when the run's root row is gone |
| `stepLastActivityAt` | the step's last activity |
| `stepWords` (Dispatch page) | the `STATE_WORDS` word for `stepState` |

**The status word keeps every value it had**, so an agent filtering `?status=done` or polling for `taken` keeps
working; it is now decided by the step's stored state:

| Step state | Status word |
|---|---|
| queued | `queued` (a row still in the queue) |
| working | `taken` |
| parked | `taken` (a `[pending]` park always read `taken`) |
| waiting on you | `blocked` |
| done | `done`, or `skipped` (an abort row whose cancel was refused) |
| failed | `failed` |
| stopped | `aborted` or `closed`, or the stored `cancelled` / `expired` of a row that never ran |

`?status=<word>` selects the rows whose stored state gives that word (`storedFilterForStatus`). The word reads the
stored state, not the run-adjusted one, because only stored values can be filtered in the database; `stepState` and
`runState` carry the run's view. The long poll of `GET /api/proxy/dispatch/:id?wait=` ends when the step has ended
(done, failed, stopped), and the Dispatch page follows a row live only while its shown state is working or parked.

The run page (P3, LIN-4622) reads it too: the run read (`getRunsForIssues` / `getRunsForWorkspace`, lib/pipeline-loops.js)
asks the store for each row's step view, so every loop carries `stepState` (as its run shows it), `stepWords`, `runState`
and `stepLastActivityAt`, and a loop's `lineageId` is its step by `membership`. The run view (lib/run-view.js) words each
step from `STEP_STATE_WORDS` and carries the run's state; the page's waiting banner and live PR line read that state. The
page is at `/workspace/:urlKey/observation/run/:runId`; the old `/observation/session/:id` answers a temporary redirect
(302), so a revert leaves no cached redirect behind.

The task page reads it too (P3, LIN-4622): its loop read asks for step views (`getLoopsForIssue` with `steps`), and each
attempt's state is its step's (`attemptStateOf`, lib/task-page-loader.js), in the page's own names (a stopped step keeps
how it stopped: aborted, closed, cancelled, expired, else stopped), worded from `STATE_WORDS` (`STAGE_STATE_WORD`,
lib/run-view.js). Every delivery of a step reads the step's state, so a delivery a later one took over reads the step's,
and a finished run shows none of its deliveries running. A run row's face (lib/render-run-steps.js, shared by the run
page and the task page) says the same. The task timeline ("Steps on one clock") draws a lane running from the
page's open attempts (LIN-4405) and words it by that attempt's step state. A loop read without a step view (a loop built by hand) goes through
`stepStateOfLoop` / `stepStatesOfLoops` in lib/step-state.js, the rule's single-delivery form over the facts the loop
builder took with the rule's own readers, grouped into steps as a run read groups them; no page decides on its own.

Home and the Runs page read it too (P3, LIN-4622). Home's rows come from the task page's attempts (a kick-off whose
step is working keeps its task running). The Runs page's card takes the run's state from `statesOfRun`
(lib/run-view.js, the run page's own reading): ended or not, waiting on you, failed, stopped; its run segments say their
step's state; every word comes from `STATE_WORDS`. `runIsTerminal` (lib/run-loop-state.js) is that run state, for
every caller. The Runs page's default feed and the summary gate read runs from the materialized store
(lib/observation-sessions-store.js), and the run state reads the clock, so a stored run keeps only the rule's inputs
(each step's state and `stepLastActivityAt`, `storedRunOf` in lib/run-view.js) and both store reads derive the run
state and the shown step states at read time (`runAtNow`): a stored card never holds the state it had when written.
An unfinished run with no activity for `RECENT_ACTIVITY_MS` reads idle (it was 24 hours); which tab a run
sits in is a separate 24-hour display window, named for the tab and not for activity (`ACTIVE_TAB_WINDOW_MS`,
routes/dashboard-run-state.js; `inActiveTabAt` in routes/dashboard-feed.js). The page reads that window from the server
(`activeTabWindowMs` in its embedded data) and keeps no copy, so "recently active" means only the 15-minute rule.

## The Live console (P2, LIN-4621)

The Live console reads its loops with each row's step (`getLoopsForWorkspace(urlKey, { steps: true })`: the step
view the proxy API reads, from the store's `listHistory` `withLineage`), and its lanes, events and timeline decide
from it, never from a row's own markers. It reads the one Loop step shape the run pages read (P3): the flat keys
`stepState`, `stepStatus`, `runState`, `stepCompletedAt` and `stepLastActivityAt`, with the loop's `lineageId` as its
step. A delivery still in the queue reads `queued` and has not been picked up, so it is no lane, has no end and ends
no other bar.

- **Lanes.** A delivery is a lane member while its step, as shown in its run, is working or parked (`isLoopActive`) or
  waiting (`memberWaiting`). A lane quiet beyond the one 15-minute clock drops. An agent-status-only lane shows for
  a task only when the rule has not answered for it (`statusLaneRuledByStep`): none while the task has a lane
  candidate read with its step, and none when its `working` event is not newer than the end of the task's latest
  ended step, so a finished run shows no lane. A status session that starts after the task's run ended keeps its lane.
- **Events.** A step's end is announced once, on its newest delivery, at the step's end time; a delivery whose own
  `[done]` the step has since moved past (a rework) announces no end.
- **Timeline.** A bar ends at the earliest of its own end, its step's end and the next delivery of its step being
  picked up. It takes its step's colour: an ended step's outcome (done; failed; stopped by an abort reads failed,
  otherwise the neutral colour), and an unfinished step's current state for every one of its bars. Only an unfinished
  step's newest delivery, active within the clock, is drawn running; a quiet one reads stale. Every step of a finished
  run has ended, so it draws nothing running and no stale tail.

A loop read without its step view (a loop built by hand) is read by the rule's single-delivery form
(`stepViewOfLoop`, `lib/step-state.js`: its own feedback and stamp, as `deriveStepState` reads one delivery). LIN-4623
deleted the per-row rule that answered for such a loop before (`rowLoopIsRunning`, `rowLoopEnd`, `loopIsWaiting`,
`effectiveAgentState`) with the Loop's own `terminalStatus`, `terminalCompletedAt` and `agentState`: no Loop carries a
per-row finished-ness now, and every production read that asks whether work ended reads with `steps`. A delivery's own
end marker survives only as an event, `ownEnd` (`{status, at}`), read as history: the stages a run reached, the run
paragraph's gate and the observation store's activity time, never to decide whether a step or run has finished.
`lib/live-console.js` itself decides no finished-ness and imports no marker parser.

The observer, the ticket closer's lanes, liveness, `computeWait`, `isLoopTerminal`, the KPIs, the effort readout and
the run records read this rule too (P4, LIN-4623).

## Old names and new names

Behaviour landed first under the old stored names (P1 to P4), read through one accessor per field; the stored
names changed in the renames (R1 to R4). **Since R3 (LIN-4626) the stored names are the new ones**: its migration
(`lib/stored-key-migration.js`, run by `scripts/migrate-stored-keys-lin4626.mjs`) set every new key from the old one and
built the new indexes, the code's table of stored keys then flipped, and the migration dropped the old indexes and keys.
**Since R4 (LIN-4627) the old names are retired**: answers carry only the new names, and an input that still sends an old
name is refused 422 `RETIRED_WIRE_NAME`, naming the new one (`lib/retired-wire-names.js`, the one table of them; the
alias helpers and `lib/wire-names.js` are gone).

| Old | New |
|---|---|
| `rootItemId` | `stepId` |
| `sessionId` (row field) | `reportsTo` |
| `sessionGroupId` | `runId` |
| records kind `run`, the `"run"` field, `runRecordId` | kind `pass`, `"pass"`, `passId` |
| a record's `lineage` | `step` |
| `lineageStatus`, `lineageCompletedAt`, `lineageFeedbackCount`, `lineageBasis`, `lineageStatusBasis` (stored on rows) | `stepStatus`, `stepCompletedAt`, `stepFeedbackCount`, `stepBasis`, `stepStatusBasis` |
| `deriveLineageFields`, `lib/lineage-membership.js`, `lib/dispatch-lineage.js`, `lib/dispatch-lineage-status.js`, `_buildSessions`/`getSessionsFor*`, `/session/:id` | `deriveStepFields`, `lib/step-membership.js`, `lib/step-groups.js`, `lib/step-state.js`, `buildRuns`/`getRunsFor*`, `/run/:id` (the old URL redirects) |

Prompt wording follows ("Your run:" becomes "Your pass:").

The code's own names followed the levels too (LIN-4617, finding-071a00da): where Harbour called a run a "session" it now
says run, and where the task page called a delivery under a stage a "session" it says attempt. The run record names its
id `runId`.

| Old | New |
|---|---|
| a run record's `sessionId`, `session` (variables, the Runs store's doc fields, the Live console's lane, event and timeline `sessionId`, `childSessionId`) | `runId`, `run`, `childRunId` |
| `sessionIdByLoop`, `sessionIdOf`, `runStatesOfSession`, `sessionIsTerminal`, `readSessionById`, `pointReadSession`, `countDistinctTasksForSession` | `runIdByLoop`, `runIdOfLoop`, `statesOfRun`, `runIsTerminal`, `readRunById`, `pointReadRun`, `countDistinctTasksForRun` |
| `buildSessionPayload`, `deriveSessionStatus`, `deriveSessionWaiting`, `isStandaloneSession`, `splitSessionsFeed`, `mergeSessions` | `buildRunPayload`, `deriveRunStatus`, `deriveRunWaiting`, `isStandaloneRun`, `splitRunsFeed`, `mergeRuns` |
| `renderSessionPage`, `lib/render-session.js`, `lib/sessions-view.js` (`buildSessionCounts`, `toSessionView`), `routes/dashboard-session-state.js`, `public/sessions.js` (`SessionsSection`, `GET /api/sessions/:identifier`) | `renderRunPage`, `lib/render-run.js`, `lib/runs-view.js` (`buildRunCounts`, `toRunView`), `routes/dashboard-run-state.js`, `public/runs.js` (`RunsSection`, `GET /api/runs/:identifier`) |
| the task page's `sessions`, `sessionStateOf`, `sessionFactsOf`, `toSessions`, `sessionMessage`, `sessionSummaryOf`, `runSessionsOf`, `sessionsVisible`, `sessionsLine`, the `/state` reply's `sessions` block | `attempts`, `attemptStateOf`, `attemptFactsOf`, `toAttempts`, `attemptMessage`, `attemptSummaryOf`, `runAttemptsOf`, `attemptsVisible`, `attemptsLine`, `attempts` |
| the 24-hour Runs tab window `ACTIVE_WINDOW_MS`, `recentlyActiveAt`, the page's own `isRecentlyActive` | `ACTIVE_TAB_WINDOW_MS`, `inActiveTabAt`, `inActiveTab` |

The rest followed under decision-4a2b325a (question-af04f3ff): the Ship's Biscuit's run sources, the run rollup and
the task timeline's input. On the Runs page client (public/observation.js) a card's segment was called a run, so the
segments were renamed first and then the run-meaning "session" names.

| Old | New |
|---|---|
| the Runs page card's payload `runs`, `runCount` (routes/dashboard-feed.js `buildRunPayload`; one entry per segment) | `segments`, `segmentCount` |
| public/observation.js segment names: `toggleRun`, `isTerminalRun`, `runsByLineage`, `runsByTask`, `runSummaryState`, `runSummaryFetched`, `ensureRunSummary`, `storeRunSummary`, `generateRunSummary`, `RUN_STATE`, `runState()`, `expandedRuns` | `toggleSegment`, `isTerminalSegment`, `segmentsByLineage`, `segmentsByTask`, `segmentSummaryState`, `segmentSummaryFetched`, `ensureSegmentSummary`, `storeSegmentSummary`, `generateSegmentSummary`, `SEGMENT_STATE`, `segmentState()`, `expandedSegments` |
| public/observation.js run names: `sessionIndex`, `expandedSessions`, `knownSessions`, `warnedSessions`, `toggleSession`, `repaintSession`, `repaintSessionBody`, `refreshSessionCard`, `sessionSignature`, `sessionHref`, `fillSessionHead`, `makeSessionCard`, `applySessionState`, `diffSessionList`, `renderSessionBody`, `ensureSessionDetail`, `ensureSessionContext`, `sessionParkedWait`, `sessionsUrl`, `pollSessions`, `compactWaitSessions`, `waitingSessions`, `SESSION_PILL` | `runIndex`, `expandedRuns`, `knownRuns`, `warnedRuns`, `toggleRun`, `repaintRun`, `repaintRunBody`, `refreshRunCard`, `runSignature`, `runPageHref`, `fillRunHead`, `makeRunCard`, `applyRunState`, `diffRunList`, `renderRunBody`, `ensureRunDetail`, `ensureRunContext`, `runParkedWait`, `runsFeedUrl`, `pollRuns`, `compactWaitRuns`, `waitingRunPool`, `RUN_PILL` |
| a Ship's Biscuit run source `session:<runId>`, kind `session`, `snapshot.sessionId`; `sessionToSource`, `sessionOutcome`; the edition model's `sessions` input and `counts.sessions`; "An autopilot session" | `run:<runId>`, kind `run` (`RUN_SOURCE_KIND`, lib/ship-biscuit.js), `snapshot.runId`; `runToSource`, `runOutcome`; `runs`, `counts.runs`; "An autopilot run". Editions stored before the rename are migrated by `scripts/migrate-biscuit-sources-lin4617.mjs` (`migrateRunSourceIds`, lib/ship-biscuit-history-store.js) |
| the chat tools `list_task_sessions`, `get_session`, `list_active_sessions` and their `sessions` output key; get_run's per-row `runs`, a row's `runCount` and `parentSessionId`; `projectActiveSession`, `selectSessionLane`, `foldSessionLane`, `requireSessionStores`, `SESSION_LANE_PRECEDENCE` (lib/chat-tools.js) | `list_task_runs`, `get_run`, `list_active_runs`, `runs`; `deliveries`, `deliveryCount`, `parentRunId`; `projectActiveRun`, `selectRunLane`, `foldRunLane`, `requireRunStores`, `RUN_LANE_PRECEDENCE`. Saved chats never replay a tool call (`filterChatTurns`, lib/chat-transcript.js, keeps only plain user and assistant text), so no old tool name reaches the model |
| the rollup's `hashSession` and its seam `hashSessionFn`; the rollup prompt's `Session: <runId>` line and its "autopilot session" words | `hashRun`, `hashRunFn`; `Run: <runId>`, "autopilot run" |
| `taskTimeline({ sessions })` (lib/task-timeline.js; each is a cost read's worker session, which is a step) | `taskTimeline({ steps })` |

Kept as stored data, on purpose: the rollup cache's hashed slice keeps the key `sessionId` for the run id
(`hashRun`, lib/session-summary-cache.js). The key is inside the digest stored as every cached rollup's `inputHash`, so
renaming it would regenerate every cached rollup (an LLM call each) and no reader would gain anything;
`tests/unit/session-summary-cache.test.js` pins the digest of a fixed run.

`RETIRED_CODE_NAMES` (`lib/retired-wire-names.js`) lists the retired function and module names, so the retired-names
census fails if one comes back.

## What holds it in place

- `tests/unit/lin-4620-step-agreement.test.js`: one fixture (LIN-3510's shape, a rework after `[done]`, a wake
  not yet tagged, two workers under one supervisor) and every surface's step and run state for it. Each later
  piece adds its surfaces to the same fixture.
- `tests/unit/lin-4620-marker-import-census.test.js`: a module outside an allowlist that imports a status-marker
  parser from `lib/dispatch-terminal.js` fails. The allowlist only shrinks. It holds only the rule's owner
  (`lib/step-state.js`) and the event and measurement owners, each with its reason: they read a marker as an event or a
  measure, never to decide whether a step or run has finished.
