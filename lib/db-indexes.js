// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Boot-time database index creation (LIN-610).
 *
 * Declares the full set of indexes the app's collections need. The `boot` tier
 * is applied idempotently at startup via `ensureIndexes(db)`. Running it on
 * every boot IS the deploy mechanism for that tier — `createIndex` is a no-op
 * when an identical index already exists (MongoDB and MangoDB both early-return
 * on a matching spec), so there is no migration framework and the stores stay
 * untouched.
 *
 * Two tiers (LIN-3811). A spec's optional `tier` is `'boot'` (the default, so
 * the specs below that say nothing are unchanged) or `'deferred'`:
 * - `boot` specs are awaited before `app.listen` (server.js). They are the
 *   small and unique correctness indexes, so a boot build is instant.
 * - `deferred` specs are declared here but NOT built at boot. Boot does not
 *   build them, so a build over a large lifetime-retained collection never holds
 *   a deploy. After `listen` the server REPORTS their state
 *   (`reportDeferredIndexes`: built or pending, matched by key spec, not name)
 *   and, once, a short while later, BUILDS any still pending one in the
 *   background (`scheduleDeferredIndexBuild`, LIN-3865): not awaited, so neither
 *   boot nor `/health` waits on it, and a failure is logged and retried on the
 *   next boot, never looped. LIN-3865 supersedes LIN-3811's "built only by the
 *   script, with a hand step" rule on John's 24 Oct words (agents create the
 *   indexes, no separate sign-off). `scripts/apply-deferred-indexes.mjs --apply`
 *   remains as the manual tool (it is how the first production build was run).
 *   A deferred spec must be non-unique and carry no TTL: those are correctness
 *   indexes and belong in the boot tier. Declaring a deferred spec builds
 *   nothing at boot, so deploy order does not matter. Runbook:
 *   docs/runbooks/deferred-index-build.md.
 *
 * Design decisions (see LIN-610):
 * - Production is moving to a `readWrite@linear-viewer`-only user (LIN-3772, pending
 *   cutover; docs/runbooks/mongodb-app-user.md). Write every spec as if `ensureIndexes`
 *   already runs as that user, so a spec must never need `collMod`/`dbAdmin`.
 *   `createIndex` (TTL, unique, sparse, partial) is covered by `readWrite`. Changing an
 *   existing index's options is an operator step as root (it throws `IndexOptionsConflict`
 *   through `ensureIndexes` even as root).
 * - NO TTL indexes (outside the one exception below). Every remaining expiry
 *   field gets a plain index only; the hourly `.cleanup()` loop
 *   (lib/hourly-cleanup.js, armed from server.js) stays its sole, authoritative
 *   evictor. The plain index just accelerates its
 *   `deleteMany({ <field>: { $lt: now } })` range scan in production. (MangoDB
 *   has no TTL daemon, so plain indexes also keep dev/prod behaviour identical.)
 *   One named exception: `email-magic-links` (LIN-1892) has a TTL on
 *   `expiresAt` in place of a `.cleanup()` loop. Its expiry is enforced by
 *   every MagicLinkStore query (`expiresAt: { $gt: now }`), so the TTL only
 *   removes dead rows, and MangoDB never running it changes no behaviour.
 * - Evidence stores: plain timestamp indexes, no evictor (LIN-3163, LIN-3157 B).
 *   The six evidence stores (dispatch-history, prompt-traces, foreman-status,
 *   llm-call-log, proxy-events, credential-lifecycle-events) are retained for
 *   the project's lifetime: they no longer stamp an expiry field and no longer
 *   have a `.cleanup()` evictor. One opt-in exception (LIN-4638): prompt-traces
 *   are kept forever unless a workspace's owner sets a shorter time for traces;
 *   the hourly loop then deletes `{urlKey, timestamp < cutoff}` for that
 *   workspace only (lib/prompt-trace-retention.js), served by the paged-list
 *   index below through its `{urlKey, timestamp}` prefix, so no new index. Their paged-list reads page over the FULL
 *   retained history, so each paged list's index key must match that list's
 *   sort key EXACTLY — otherwise the planner cannot satisfy the sort from the
 *   index and falls back to a full-workspace blocking sort (the post-deploy
 *   defect LIN-3163 fixes; A2's `{urlKey, timestamp:-1}` omitted the trailing
 *   `_id`/`_seq` tie-break). The four paged lists therefore declare
 *   `{urlKey, timestamp:-1, _id:-1}` (proxy-events, foreman-status,
 *   llm-call-log) and `{urlKey, timestamp:-1, _seq:-1, _id:-1}` (prompt-traces,
 *   whose sort keeps the same-millisecond `_seq` tie-break). Changing a list's
 *   sort without changing its index key here silently reintroduces the
 *   blocking sort, so keep the two in lockstep. The same holds for a windowed
 *   read (LIN-3811): the range predicate (the read horizon,
 *   `lib/read-horizon.js`) must have a declared index whose equality prefix and
 *   range field match it. Declared means in `INDEX_SPECS`, deferred if large,
 *   never only in a runbook. Named exceptions, each deliberately unindexed:
 *   `close-out-events {urlKey, merged, prMergedAt}` (LIN-3713 recorded "no new
 *   index": the urlKey prefix serves it; LIN-4381's `listMergedSince`, the
 *   periodicals route's landings, reads the same shape, capped); `accounts {createdAt}` in
 *   `milestone-funnel.js` (small collection); `dispatch-queue {dispatchedAt}`
 *   in the queue half of `listObservedWorkspaceKeys` (evicted after 24 h, so
 *   small); `kpi-daily-rollup {day}` in `kpi-daily-rollup.js` (about one row
 *   per workspace per day; the distinct has no equality prefix and `{urlKey,
 *   day}` is the only index); and `task-mode-store.countByEntryRung` (LIN-3810
 *   finding L1: `task-mode-events {at:1}` is ALREADY declared below, the defect
 *   is the JS-side `since` filter over `find({})`, so do not "fix" it by adding
 *   an index). No TTL index and no
 *   expiry-keyed index is declared for them. `observation-sessions` is a TTL'd
 *   derived read-model (not evidence) and keeps its own `{historyExpiresAt}`
 *   cleanup index.
 * - `unique` builds are non-fatal. A unique build over pre-existing duplicates
 *   throws in production MongoDB; we log and continue rather than wedge a deploy.
 *   tokenHash is a SHA-256 hash, so a real collision is effectively impossible —
 *   a failure means corrupt/legacy data needing manual cleanup, not a deploy
 *   blocker.
 * - Dev vs prod: MangoDB has no query planner, so in dev these indexes give
 *   unique-constraint correctness only; production MongoDB gets the query speedup.
 *   The same portable code is safe in both.
 *
 * Deliberately NOT indexed (pure composite-`_id` lookups, already covered by the
 * auto `_id` index): user-preferences, workspace-preferences,
 * run-summary-cache, session-summary-cache, scheduler-locks
 * (LIN-2128 — one lock document per registered job, `_id: 'tick:<name>'`;
 * seed/acquire/extend all filter on that bare `_id`, so there is nothing an
 * extra index would buy), account-merge-events (LIN-2233 — write-only append
 * log with no field-keyed read path today; a query pattern arriving with
 * Ticket D's broader credential-lifecycle-events work should add one then),
 * harbour-comments (LIN-2648/LIN-2649 — composite `${urlKey}::${commentId}`
 * key; `wereRecordedByHarbour`'s batch read filters on that same `_id` via
 * `$in`, so the automatic `_id_` index already serves it), workspace-halt
 * (LIN-2994/LIN-3023 — `_id: urlKey`; get/set/clear all filter on that bare
 * `_id`, so there is no query pattern beyond a point read), model-routing
 * (LIN-3853 — `_id: urlKey`; read and written by that bare `_id` only),
 * credential-key-check (LIN-4661 — one document, `_id: 'canary'`, read at boot
 * by that bare `_id`; lib/credential-key-canary.js).
 */

// Each spec: { collection, keySpec, options, reason }.
// `options` is passed straight to `createIndex` (e.g. { unique: true }).
export const INDEX_SPECS = [
  // --- Hot per-request token validation (full-scan today) ---
  {
    collection: 'proxy-tokens',
    keySpec: { tokenHash: 1 },
    options: { unique: true },
    reason: 'per-request proxy token validation (lib/proxy-tokens.js)'
  },
  {
    collection: 'proxy-tokens',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'token management list by workspace'
  },
  {
    collection: 'proxy-tokens',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'cleanup deleteMany range scan'
  },
  {
    collection: 'dispatch-tokens',
    keySpec: { tokenHash: 1 },
    options: { unique: true },
    reason: 'per-request dispatch token validation (lib/dispatch-tokens.js)'
  },
  {
    collection: 'dispatch-tokens',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'token management list by workspace'
  },
  {
    collection: 'harbour-feedback-tokens',
    keySpec: { tokenHash: 1, used: 1, expiresAt: 1 },
    options: {},
    reason: 'atomic single-use claim (lib/harbour-feedback-tokens.js)'
  },

  // --- Workspace-scoped list + expiry reads ---
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, expiresAt: 1 },
    options: {},
    reason: 'active-item list by workspace (lib/dispatch-store.js)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'cleanup deleteMany range scan'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, issueIdentifier: 1 },
    options: {},
    reason: 'issue-scoped active-item read (getLoopsForIssue, LIN-613)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { dispatchedBy: 1, dispatchedAt: 1 },
    options: {},
    reason: 'per-account dispatch reads oldest first: the milestone funnel\'s first Go / PR opened (lib/milestone-funnel.js, LIN-2952) and the per-account fresh-run count over the UTC day, read first by countFreshRunsSince over active rows (LIN-3238). Plain, non-TTL.'
  },
  {
    collection: 'dispatch-history',
    keySpec: { dispatchedBy: 1, dispatchedAt: 1 },
    options: {},
    reason: 'per-account dispatch reads oldest first: the milestone funnel\'s first Go / PR opened (lib/milestone-funnel.js, LIN-2952) and the per-account fresh-run count over the UTC day across archived rows, read by countFreshRunsSince after the queue (LIN-3238). Plain, non-TTL.'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'history list by workspace (lib/dispatch-store.js)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, issueIdentifier: 1 },
    options: {},
    reason: 'issue-scoped history read (getLoopsForIssue, LIN-613)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, resolvedAt: -1 },
    options: {},
    // LIN-2079 (PR #1145 review ledger item 3): listHistory's `{status,
    // silentSince}` diagnostic read is a RESIDUAL filter on top of this index —
    // it adds no index of its own and relies on this one to keep the scan
    // bounded to a urlKey's newest-N. Dropping or re-keying this spec silently
    // turns that read into a full-collection scan with no test failing, since
    // nothing in CI pins the query plan. Named here so the dependency is
    // visible at the thing it depends on.
    reason: 'bounded newest-first history read — index-backs the sort+limit pushed into listHistory so /api/proxy/dispatch reads a top-N slice, not the whole feedback-bearing history (LIN-1030); also carries listHistory\'s LIN-2079 {status, silentSince} residual filter'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, reportsTo: 1 },
    options: {},
    reason: 'session-scoped history read for the Observation materializer closure (LIN-623)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, reportsTo: 1 },
    options: {},
    reason: 'session-scoped live read for the Observation materializer closure (LIN-623)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, followUpTo: 1 },
    options: {},
    reason: 'followUpTo BFS discovery for the Observation materializer closure (LIN-1307)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, followUpTo: 1 },
    options: {},
    reason: 'followUpTo BFS discovery for the Observation materializer closure (LIN-1307)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, runId: 1 },
    options: {},
    reason: 'durable session-group read for the Observation materializer closure, O(1) instead of a followUpTo chain-walk (LIN-1341)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, runId: 1 },
    options: {},
    reason: 'durable session-group read for the Observation materializer closure, O(1) instead of a followUpTo chain-walk (LIN-1341)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, stepId: 1 },
    options: {},
    reason: 'per-runner-session lineage candidate lookup for _collectGroupFeedback, O(1) instead of an unindexed scan (LIN-1468)'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, stepId: 1 },
    options: {},
    reason: 'per-runner-session lineage candidate lookup for _collectGroupFeedback, O(1) instead of an unindexed scan (LIN-1468)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, producingItemId: 1, producingItemAttempt: -1 },
    options: {},
    reason: 'wake-row lookup by producing item, backing the durable wake witness (LIN-1698 Phase 1). No reader in Phase 1 — declared ahead of the reconciliation-sweep follow-up ticket, the field\'s first consumer'
  },
  {
    collection: 'dispatch-queue',
    keySpec: { urlKey: 1, producingItemId: 1, producingItemAttempt: -1 },
    options: {},
    reason: 'wake-row lookup by producing item, backing the durable wake witness (LIN-1698 Phase 1). No reader in Phase 1 — declared ahead of the reconciliation-sweep follow-up ticket, the field\'s first consumer'
  },
  {
    collection: 'wake_shadow',
    keySpec: { urlKey: 1, day: 1 },
    options: {},
    reason: 'per-day wake-shadow tally read (GET /api/proxy/wake-shadow), scoped to one workspace over a bounded day range (LIN-3257). Plain, non-TTL; the verdict/prior docs are point-reads on the auto _id index.'
  },
  {
    collection: 'foreman-status',
    keySpec: { urlKey: 1, taskIdentifier: 1 },
    options: {},
    reason: 'issue-scoped agent-status read (getLoopsForIssue, LIN-613)'
  },
  {
    collection: 'foreman-status',
    keySpec: { urlKey: 1, dispatchId: 1 },
    options: {},
    reason: 'general-anchor agent-status read (getRunsForIssues extraItems, LIN-2934 D1)'
  },
  {
    collection: 'observation-sessions',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'hot Observation feed read of the materialized read-model (LIN-623)'
  },
  {
    collection: 'observation-sessions',
    keySpec: { historyExpiresAt: 1 },
    options: {},
    reason: 'derived read-model cleanup deleteMany range scan (LIN-623)'
  },

  // --- LIN-3162 (LIN-3157 A2) / LIN-3163 (B, post-deploy index fix): plain timestamp indexes for the DB-side reads ---
  // The four paged lists filter/sort/skip/limit in the database over the
  // workspace's FULL retained history. Each index key below must match its
  // list's sort key EXACTLY (after the `urlKey:1` prefix), so the planner can
  // satisfy the sort from the index instead of a full-workspace blocking sort.
  // A2's `{urlKey:1, timestamp:-1}` shape did not cover the trailing `_id`
  // (and `_seq`) tie-break, so in production the planner treated it as
  // equal-cost with the vestigial expiry index and kept the blocking sort
  // (LIN-3163). B removed the pre-A2 `{urlKey, expiresAt}` /
  // `{historyExpiresAt}` evidence-store specs: those stores are
  // lifetime-retained (plain timestamp indexes, no evictor — see the design
  // note above). LLM-call-log keeps a per-issue successor for the issue-scoped call read.
  {
    collection: 'proxy-events',
    keySpec: { urlKey: 1, timestamp: -1, _id: -1 },
    options: {},
    reason: 'lifetime newest-first event list, index-covering listEvents\' {timestamp:-1,_id:-1} sort (LIN-3162; extended LIN-3163)'
  },
  {
    collection: 'foreman-status',
    keySpec: { urlKey: 1, timestamp: -1, _id: -1 },
    options: {},
    reason: 'lifetime newest-first status list, index-covering listStatus\' {timestamp:-1,_id:-1} sort (LIN-3162; extended LIN-3163)'
  },
  {
    collection: 'llm-call-log',
    keySpec: { urlKey: 1, timestamp: -1, _id: -1 },
    options: {},
    reason: 'lifetime call-log reads over {urlKey, timestamp >= horizon}: the store\'s one listInHorizon read (Settings › Health, Ship\'s Biscuit Weather, Settings › Models; the feature filter is applied over this range), which filter on urlKey and the timestamp bound (LIN-3162; extended LIN-3163; LIN-4179)'
  },
  {
    collection: 'llm-call-log',
    keySpec: { urlKey: 1, issueIdentifier: 1, timestamp: -1 },
    options: {},
    reason: 'per-issue call-log read over the horizon (the issueIdentifier filter of listInHorizon with since, LIN-3162; LIN-4179)'
  },
  {
    collection: 'prompt-traces',
    keySpec: { urlKey: 1, timestamp: -1, _seq: -1, _id: -1 },
    options: {},
    reason: 'lifetime newest-first trace list, index-covering listTraces\' {timestamp:-1,_seq:-1,_id:-1} sort including the same-millisecond _seq tie-break (LIN-3162; extended LIN-3163)'
  },

  // --- Task-mode events (LIN-2942) ---
  // Append-only and lifetime-retained like the evidence stores above (no TTL,
  // no evictor). Reads are per account (merge group via `$in`) and per task,
  // oldest first.
  {
    collection: 'task-mode-events',
    keySpec: { accountId: 1, urlKey: 1, issueIdentifier: 1, at: 1 },
    options: {},
    reason: 'per-account per-task mode read, oldest first (getTaskMode; accountId prefix also serves listForAccount) (lib/task-mode-store.js, LIN-2942)'
  },
  {
    collection: 'task-mode-events',
    keySpec: { at: 1 },
    options: {},
    reason: 'instance-wide time-ordered read for countByEntryRung (lib/task-mode-store.js, LIN-2942)'
  },
  // LIN-4104 D2: the filled button reads a group's latest dispatch on one workspace, newest first (lastDispatchReach), in
  // lockstep with that query's shape ({accountId: {$in: group}, urlKey, act: 'dispatch'} sorted by `at`).
  {
    collection: 'task-mode-events',
    keySpec: { accountId: 1, urlKey: 1, at: 1 },
    options: {},
    reason: 'latest dispatch per account group and workspace, newest first (lastDispatchReach: the filled run button, LIN-4104 D2)'
  },

  // --- Close-out events (LIN-3248, P3 of LIN-2949) ---
  // Append-only and lifetime-retained like the evidence stores above (no TTL, no
  // evictor). The unique key is the record's idempotency contract: a re-read of
  // the same merge (`urlKey + prUrl + headSha`) must not write a second row.
  {
    collection: 'close-out-events',
    keySpec: { urlKey: 1, prUrl: 1, headSha: 1, by: 1 },
    options: { unique: true },
    reason: 'close-out idempotency on the merge key, urlKey + prUrl + headSha + by — a press and the person\'s later merge on the same head are distinct (lib/close-out-events-store.js, LIN-3248)'
  },
  {
    collection: 'close-out-events',
    keySpec: { urlKey: 1, issueIdentifier: 1, at: 1 },
    options: {},
    reason: 'per-task close-out event read, oldest first (listForIssue; lib/close-out-events-store.js, LIN-3248)'
  },
  {
    collection: 'close-out-events',
    keySpec: { by: 1, accountId: 1, at: 1 },
    options: {},
    reason: 'earliest press for an account group, oldest first: the funnel\'s merge-clicked step (firstPressAt; lib/close-out-events-store.js, LIN-3500)'
  },

  // --- Model routing log and presets (LIN-3853) ---
  // The log is ordered by `seq` (the table's version after the change). The unique key is
  // the write protocol's second guard: two writers can never record the same seq, and the
  // seeded first entry's insert is idempotent on it. A unique spec cannot be deferred, so
  // both are boot tier; presets are capped at 20 per workspace, so a boot build is instant.
  {
    collection: 'model-routing-log',
    keySpec: { urlKey: 1, seq: 1 },
    options: { unique: true },
    reason: 'one log entry per table version, and the newest-first read (getLog; lib/model-routing-store.js, LIN-3853)'
  },
  {
    collection: 'model-routing-presets',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'list and count a workspace\'s table presets (lib/model-routing-store.js, LIN-3853)'
  },

  // --- Workspace change log (LIN-3846) ---
  // Read newest-first per workspace (getLog; lib/workspace-change-log.js). A non-unique key:
  // unlike the routing log there is no version to keep one-per-seq. Boot tier: the log is small.
  {
    collection: 'workspace-change-log',
    keySpec: { urlKey: 1, at: -1 },
    options: {},
    reason: 'a workspace\'s everyone-changes, newest first (lib/workspace-change-log.js, LIN-3846)'
  },

  // --- Liveness alarms (LIN-3258, M21 option A) ---
  // The route reads `{urlKey, clearedAt}` (open/cleared/all) newest-fired
  // first. One row per incident; cleared rows are retained until a future
  // retention policy (explicitly a follow-up, not wired here). Plain, non-TTL.
  {
    collection: 'liveness-alarms',
    keySpec: { urlKey: 1, clearedAt: 1, startedAt: -1 },
    options: {},
    reason: 'per-workspace alarm list (open/cleared/all), newest-fired first (lib/liveness-alarm-store.js, LIN-3258)'
  },

  // --- Local provider: every page load for local workspaces ---
  {
    collection: 'local-issues',
    keySpec: { scope: 1, kind: 1 },
    options: {},
    reason: 'per-page list (lib/local-store.js)'
  },
  {
    collection: 'local-issues',
    keySpec: { scope: 1, kind: 1, identifier: 1 },
    options: {},
    reason: 'identifier lookup (lib/local-store.js)'
  },
  {
    collection: 'local-issues',
    keySpec: { scope: 1, kind: 1, parentId: 1 },
    options: {},
    reason: 'children lookup (lib/local-store.js)'
  },

  // --- Workspace management lists ---
  {
    collection: 'custom-prompts',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'per-workspace custom prompt list'
  },
  {
    collection: 'report-history',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'per-workspace roadmap report list'
  },

  // --- Durable run paragraph (LIN-3253, LIN-2948 S3) ---
  // One paragraph per run, deliberately NO TTL: dispatch evidence is
  // lifetime-retained (LIN-3163), so the paragraph must outlive the 7- and
  // 30-day caches. The unique pair is the store's key, declared explicitly
  // because MangoDB's automatic `_id_` index does not enforce uniqueness on the
  // dev engine; real Mongo already has it via `_id`, so this is belt-and-braces
  // there. Instantiation: server.js.
  {
    collection: 'run-paragraph',
    keySpec: { urlKey: 1, runId: 1 },
    options: { unique: true },
    reason: 'urlKey:runId uniqueness — the durable run paragraph key (lib/run-paragraph-store.js, LIN-3253)'
  },

  // --- Account identity lookup ---
  // MUST precede the non-unique spec below: MangoDB's createIndex matches on
  // keySpec alone and early-returns, ignoring options AND name, so whichever
  // spec is created first wins there (real Mongo builds both regardless of
  // order). `sparse` is mandatory — createAccount() inserts `identities: []`,
  // and plain `unique` makes the SECOND identity-less account throw E11000.
  // A distinct `name` is mandatory — same keySpec + different options under
  // the auto-generated name throws code 86 on real Mongo, which
  // ensureIndexes swallows into a warning.
  // Accepted gap: on a PRE-EXISTING MangoDB ./data dir that already has the
  // non-unique spec below applied, this spec's createIndex call still
  // early-returns on the matching keySpec (MangoDB ignores options AND name
  // once a keySpec match exists) — so it no-ops there and that dir gets no
  // backstop. Real Mongo is unaffected (order-independent; both build).
  // Correctness on an affected MangoDB dir still rests on its per-collection
  // write mutex + the retained `$elemMatch` pre-check, not a fix.
  {
    collection: 'accounts',
    keySpec: { 'identities.provider': 1, 'identities.scope': 1 },
    options: { unique: true, sparse: true, name: 'accounts_identity_unique' },
    reason: 'cross-document identity uniqueness — the ONLY enforcer of the linkIdentity race (lib/account-store.js, LIN-1338); the non-unique spec below is redundant but retained (ensureIndexes has no drop mechanism; cost is one index write on a one-doc-per-human collection)'
  },
  {
    collection: 'accounts',
    keySpec: { 'identities.provider': 1, 'identities.scope': 1 },
    options: {},
    reason: 'identity conflict lookup (lib/account-store.js, LIN-1327). Superseded as the enforcement mechanism by accounts_identity_unique above (LIN-1338); kept because ensureIndexes has no drop mechanism and this predates the unique spec on any already-deployed data dir.'
  },

  // --- Connection referents (LIN-3124 PR2, D10) ---
  {
    collection: 'connections',
    keySpec: { 'referents.urlKey': 1, 'referents.provider': 1 },
    options: {},
    reason: 'connection-first read arms resolve a connection by referent (lib/connection-store.js, LIN-3124 D10); the composite-_id point lookups/upserts stay on the auto _id index'
  },

  // --- Durable workspaces + account↔workspace membership (LIN-1328) ---
  {
    collection: 'workspaces',
    keySpec: { urlKey: 1 },
    options: {},
    reason: 'urlKey lookup (lib/workspace-store.js, LIN-1328) — D\'s cutover reads through getWorkspaceByUrlKey'
  },
  {
    collection: 'account-workspaces',
    keySpec: { accountId: 1 },
    options: {},
    reason: 'an account\'s edges: copyEdgesToAccount (the merge), listEdgesForAccounts, listWorkspacesForAccount (lib/account-workspace-store.js, LIN-1328, LIN-4700)'
  },
  {
    collection: 'account-workspaces',
    keySpec: { workspaceId: 1 },
    options: {},
    reason: 'listAccountsForWorkspace (lib/account-workspace-store.js, LIN-1328)'
  },
  {
    collection: 'account-workspaces',
    keySpec: { accountId: 1, workspaceId: 1 },
    options: { unique: true },
    reason: 'dedupe backstop for bindAccountToWorkspace — application code enforces idempotency, this is a backstop only (lib/account-workspace-store.js, LIN-1328)'
  },
  // Compound, NOT `{workspaceId: 1}`: that key spec is already declared above,
  // and MangoDB's createIndex early-returns on a matching keySpec whatever the
  // options, so a partial unique index on the same key would never build
  // there. Only `role: 'owner'` edges enter the index, so uniqueness over
  // `(workspaceId, 'owner')` is exactly "at most one owner edge per workspace".
  {
    collection: 'account-workspaces',
    keySpec: { workspaceId: 1, role: 1 },
    options: { unique: true, partialFilterExpression: { role: 'owner' }, name: 'account_workspaces_one_owner' },
    reason: 'at most one owner edge per workspace — the only enforcer of bindAccountToWorkspace\'s concurrent first-binder race (lib/account-workspace-store.js, LIN-1892)'
  },

  // --- Task share links (LIN-3330) ---
  // The token hash is the lookup key (unique, like proxy-tokens); the list key
  // must match `TaskShareStore.listForTask`'s `{createdAt:-1,_id:-1}` sort
  // EXACTLY after its equality prefix (the LIN-3163 rule).
  {
    collection: 'task_share_links',
    keySpec: { tokenHash: 1 },
    options: { unique: true },
    reason: 'per-request token-hash lookup for a guest task share (lib/task-share-store.js, LIN-3330)'
  },
  {
    collection: 'task_share_links',
    keySpec: { urlKey: 1, issueIdentifier: 1, createdAt: -1, _id: -1 },
    options: {},
    reason: 'per-task newest-first share list, index-covering listForTask\'s {createdAt:-1,_id:-1} sort (lib/task-share-store.js, LIN-3330; LIN-3163 parity)'
  },

  // --- Email magic-link sign-in (LIN-1892) ---
  // Link lookups are by `_id` (the token's SHA-256), served by the automatic
  // `_id_` index; these two back the send throttle and cleanup.
  {
    collection: 'email-magic-links',
    keySpec: { emailNorm: 1, createdAt: -1 },
    options: {},
    reason: 'per-email send throttle, MagicLinkStore.recentCountForEmail (lib/email-auth.js, LIN-1892)'
  },
  {
    collection: 'email-magic-links',
    keySpec: { createdAt: -1 },
    options: {},
    reason: 'hourly send-volume alarm, MagicLinkStore.recentCount (lib/email-auth.js, LIN-3771, LIN-3789)'
  },
  {
    collection: 'email-magic-links',
    keySpec: { expiresAt: 1 },
    options: { expireAfterSeconds: 86400 },
    reason: 'TTL cleanup of spent/expired links a day after expiry — the LIN-610 no-TTL rule\'s one exception (see header); expiry itself is enforced by the query (lib/email-auth.js, LIN-1892)'
  },

  // --- Expiry cleanup only (pure _id lookups otherwise) ---
  {
    collection: 'sessions',
    keySpec: { expires: 1 },
    options: {},
    reason: 'session expiry cleanup scan'
  },
  {
    collection: 'free-tier-usage',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'free-tier usage cleanup scan'
  },
  // --- Shared rate-limit count (LIN-4687, lib/rate-limit-store.js) ---
  {
    collection: 'rate-limit-hits',
    keySpec: { prefix: 1, keyHash: 1, at: 1 },
    options: {},
    reason: 'SharedRateLimitStore.increment: one key\'s in-window hits, oldest first (find {prefix, keyHash, at > since} sort at:1)'
  },
  {
    collection: 'rate-limit-hits',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'rate-limit hits cleanup scan (sweepRateLimitHits from the hourly cleanup; no TTL, LIN-610)'
  },

  // --- Observer harness state (LIN-2129) ---
  {
    collection: 'observer-state',
    keySpec: { lastSeenAt: 1 },
    options: {},
    reason: 'cleanup() range scan for decommissioned observer instances, keyed on last-seen (not last-changed) so a live, diagnosis-unchanged instance is never evicted (lib/observer-state-store.js, LIN-2129 review F1) — the _id (instance key) point read needs no index, per the deliberately-not-indexed precedent above'
  },

  // --- Observer harness shadow action log (LIN-2132, P1-5) ---
  {
    collection: 'observer-shadow-log',
    keySpec: { urlKey: 1, recordedAt: -1 },
    options: {},
    reason: 'per-workspace newest-first read + prune-to-capacity scan (lib/observer-shadow-log.js, LIN-2132)'
  },
  {
    collection: 'observer-shadow-log',
    keySpec: { recordedAt: 1 },
    options: {},
    reason: 'cleanup() range scan for aged shadow-log entries, matching P1-2 observer-state\'s retention posture (lib/observer-shadow-log.js, LIN-2132)'
  },

  // --- Consumer heartbeats (LIN-1952) ---
  {
    collection: 'consumer-heartbeats',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'cleanup() range scan for expired heartbeats; plain index, no TTL (LIN-610), enforced by the query (lib/consumer-heartbeat-store.js, LIN-1952)'
  },
  {
    collection: 'consumer-heartbeats',
    keySpec: { urlKey: 1, receivedAt: -1 },
    options: {},
    reason: 'per-workspace newest-first live read and cap trim (lib/consumer-heartbeat-store.js, LIN-1952)'
  },
  {
    collection: 'kpi-daily-rollup',
    keySpec: { urlKey: 1, day: 1 },
    options: { unique: true },
    // LIN-3724: one row per workspace per UTC day; the job and the backfill
    // upsert on exactly this key (lib/kpi-daily-rollup.js). Boot-safe: the
    // collection is new and empty, so the build is instant. The job's marker
    // doc carries neither field, so it is the one null/null key under this index.
    reason: 'one daily KPI rollup row per workspace per UTC day; the upsert key (lib/kpi-daily-rollup.js, LIN-3724)'
  },
  // LIN-4198: one document per model request (lib/request-usage-store.js). The
  // collection is new and empty, so the specs build instantly at boot. The
  // unique key is the upsert key (a repost of the same request id lands on the
  // same document).
  {
    collection: 'request-usage',
    keySpec: { urlKey: 1, stepId: 1, requestId: 1 },
    options: { unique: true },
    reason: 'one document per model request per lineage; the upsert key (lib/request-usage-store.js, LIN-4198)'
  },
  // LIN-4212: the read key. listForAnchors finds a lineage's records by the posting row's itemId
  // (the member rows come from dispatch-history). Boot tier: the collection is small and new; the
  // loader is correct without this index, only slower, if a boot build fails.
  {
    collection: 'request-usage',
    keySpec: { urlKey: 1, itemId: 1 },
    options: {},
    reason: 'the record read listForAnchors runs over {urlKey, itemId: {$in: memberIds}} (lib/request-usage-store.js, LIN-4212)'
  },
  // LIN-4198 (now unread, LIN-4212): kept, not retired here, because ensureIndexes has no drop
  // mechanism (LIN-4217 retires it). The unique key's prefix serves the same lookup.
  {
    collection: 'request-usage',
    keySpec: { urlKey: 1, stepId: 1 },
    options: {},
    reason: 'kept until LIN-4217 retires it: the lineage lookup LIN-4198 first ran; the read now runs on {urlKey, itemId} (LIN-4212)'
  },

  // --- Deferred tier (LIN-3811): declared, never built at boot ---
  // Reported after listen and built in the background by the server (LIN-3865,
  // scheduleDeferredIndexBuild); scripts/apply-deferred-indexes.mjs --apply is
  // the manual tool (see the header). Each is non-unique with no TTL.
  {
    collection: 'dispatch-history',
    keySpec: { urlKey: 1, dispatchedAt: 1 },
    options: {},
    tier: 'deferred',
    // Ascending, not -1: for an equality plus a range the direction is
    // irrelevant, and this is the runbook's hand-built `urlKey_1_dispatchedAt_1`
    // (kpi-daily-rollup.js ROLLUP_HISTORY_INDEX points here), so a prod that
    // already has it needs no second index on the largest collection.
    reason: 'the 30-day read window under a urlKey: listHistory({since}) (loops/sessions polls and the observer, CI-wake and liveness sweeps), workspace /kpis (lib/workspace-kpi-stats.js) and the rollup backfill (LIN-3811, LIN-3161, LIN-3163)'
  },
  {
    collection: 'dispatch-history',
    keySpec: { dispatchedAt: 1, urlKey: 1 },
    options: {},
    tier: 'deferred',
    reason: 'the 30-day window with no urlKey: a covered window scan for the listObservedWorkspaceKeys distinct, the instance /kpis $match and the daily rollup job (LIN-3811, LIN-3161)'
  },
  {
    collection: 'proxy-events',
    keySpec: { timestamp: 1 },
    options: {},
    tier: 'deferred',
    reason: 'instance-wide timestamp window read by the instance /kpis (loadProxyBins, lib/kpi-stats.js); the per-workspace {urlKey, timestamp} specs do not serve it (LIN-3811)'
  },
  {
    collection: 'foreman-status',
    keySpec: { timestamp: 1 },
    options: {},
    tier: 'deferred',
    reason: 'instance-wide timestamp window read by the instance /kpis (lib/kpi-stats.js); the per-workspace {urlKey, timestamp} specs do not serve it (LIN-3811)'
  },
  {
    collection: 'owner-credentials',
    keySpec: { urlKey: 1 },
    options: {},
    tier: 'deferred',
    // LIN-1523: the key is the composite `${accountId}::${urlKey}::${provider}`
    // `_id`; LIN-3382's bind-time urlKey holder read filters on a single
    // `urlKey`, which is a collection scan. It was held for John (LIN-2954) as
    // deploy-order-sensitive, meaning a build awaited before `listen`; the
    // deferred tier removed that (LIN-3811), LIN-2954 is Done, the collection
    // is small and the index non-unique, and John's 24 Oct words replace the
    // recorded-yes requirement (LIN-3865). Built in the background after listen.
    reason: 'bind-time urlKey holder read (LIN-3382, LIN-1523); built by the server after listen like every deferred spec (LIN-3865; the LIN-2954 hold no longer applies)'
  },
  // --- LIN-4493: records (lib/records-store.js). One document per version; the current version is the highest v.
  // The unique key makes two writers of one version collide (RecordsVersionConflict), so version order is the database's.
  {
    collection: 'records',
    keySpec: { urlKey: 1, id: 1, v: 1 },
    options: { unique: true },
    reason: 'LIN-4493: the version of a record is unique; a concurrent write of the same version collides instead of forking the history'
  },
  {
    collection: 'records',
    keySpec: { urlKey: 1, kind: 1, state: 1, to: 1 },
    options: {},
    reason: 'LIN-4493: open-for-reader and backlog reads (find by kind, state and addressee)'
  },
  {
    collection: 'records',
    keySpec: { urlKey: 1, to: 1 },
    options: {},
    reason: 'LIN-4493: a reader\'s queue when the query names only the addressee (lib/records-store.js find)'
  },
  {
    collection: 'records',
    keySpec: { urlKey: 1, in: 1 },
    options: {},
    reason: 'LIN-4493: a task\'s records (GET /api/proxy/tasks/:id/records) and the project backlog (in: none)'
  },
  // A ticket's task claim. The claim document is keyed by _id (urlKey::ticket), which is the atomic step.
  {
    collection: 'records-refs',
    keySpec: { urlKey: 1, ticket: 1 },
    options: { unique: true },
    reason: 'LIN-4493: a ticket claims one task; the unique key is the atomic step that makes concurrent references to a new ticket one task'
  },
  {
    collection: 'records-refs',
    keySpec: { urlKey: 1, taskId: 1 },
    options: {},
    reason: 'LIN-4552: the reverse read, a task\'s ticket (lib/records-store.js ticketOfTask, ticketsOfTasks): Home\'s notes read it every live tick'
  },
  // The query log has no TTL (lib/db-indexes.js bans them): hourly cleanup removes rows past expiresAt.
  {
    collection: 'records-query-log',
    keySpec: { expiresAt: 1 },
    options: {},
    reason: 'LIN-4493: the hourly cleanup range-scans expired query rows (lib/hourly-cleanup.js)'
  },
  {
    collection: 'records-query-log',
    keySpec: { urlKey: 1, at: -1 },
    options: {},
    reason: 'LIN-4493: a workspace\'s query log, newest first (piece 5 readings)'
  }
]

/** The tier of a spec: `'boot'` unless it says `'deferred'`. The single reader of `spec.tier`. */
export const tierOf = spec => (spec.tier === 'deferred' ? 'deferred' : 'boot')

/** True when two index key specs are the same keys in the same order and directions. */
export const sameKeySpec = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const specLabel = spec => `${spec.collection}:${Object.entries(spec.keySpec).map(([k, v]) => `${k}_${v}`).join('_')}`

/**
 * Apply every `boot`-tier index idempotently. Best-effort per index: a failing
 * build (e.g. a `unique` build over pre-existing duplicates, which throws in
 * production MongoDB) is logged and skipped so it can never wedge startup.
 * `deferred` specs are never passed to `createIndex` here (LIN-3811).
 *
 * @param {object} db - connected MongoDB/MangoDB database handle.
 * @param {object} [opts]
 * @param {object} [opts.logger=console] - logger with a `.warn` method.
 * @returns {Promise<{applied: Array, failed: Array}>} summary of the run.
 */
export async function ensureIndexes(db, { logger = console } = {}) {
  const applied = []
  const failed = []

  for (const spec of INDEX_SPECS) {
    if (tierOf(spec) !== 'boot') continue
    try {
      const name = await db.collection(spec.collection).createIndex(spec.keySpec, spec.options)
      applied.push({ collection: spec.collection, name, keySpec: spec.keySpec })
    } catch (err) {
      failed.push({ collection: spec.collection, keySpec: spec.keySpec, error: err })
      logger.warn(
        `[db-indexes] skipped index on "${spec.collection}" ${JSON.stringify(spec.keySpec)}: ${err.message}`
      )
    }
  }

  return { applied, failed }
}

const NAMESPACE_NOT_FOUND = 26

/**
 * Read which deferred specs exist. Matches by key spec, never by name, so an
 * index built by hand under another name counts. Mongo code 26 and an empty
 * list (MangoDB may not throw 26 for an absent collection) read as pending; any
 * other `listIndexes` error reads as `'unknown'` (logged, not thrown) and must
 * never be treated as built.
 *
 * @returns {Promise<Array<{collection: string, keySpec: object, name: string|null, built: true|false|'unknown'}>>}
 */
export async function deferredIndexState(db, { logger = console } = {}) {
  const state = []
  for (const spec of INDEX_SPECS) {
    if (tierOf(spec) !== 'deferred') continue
    let built
    let name = null
    try {
      const indexes = await db.collection(spec.collection).listIndexes().toArray()
      const found = indexes.find(index => sameKeySpec(index.key, spec.keySpec))
      built = Boolean(found)
      name = found?.name ?? null
    } catch (err) {
      if (err?.code === NAMESPACE_NOT_FOUND) built = false
      else {
        built = 'unknown'
        logger.warn(`[db-indexes] could not read indexes of "${spec.collection}": ${err?.message ?? err}`)
      }
    }
    state.push({ collection: spec.collection, keySpec: spec.keySpec, name, built })
  }
  return state
}

/**
 * Build the pending deferred specs, one at a time, logging each start and
 * finish. Best-effort per spec; a spec already built (by key) is skipped, which
 * also avoids the code-85 name conflict. Two callers: the manual
 * `scripts/apply-deferred-indexes.mjs` and the server's post-listen wrapper
 * `scheduleDeferredIndexBuild` (LIN-3865).
 *
 * @param {object} [opts]
 * @param {string} [opts.only] - `<collection>:<index name>` to build just one spec
 * @returns {Promise<{applied: Array, failed: Array}>}
 */
export async function applyDeferredIndexes(db, { logger = console, only } = {}) {
  const applied = []
  const failed = []
  const state = await deferredIndexState(db, { logger })
  for (const spec of INDEX_SPECS) {
    if (tierOf(spec) !== 'deferred') continue
    if (only !== undefined && !matchesOnly(spec, only)) continue
    const current = state.find(s => s.collection === spec.collection && sameKeySpec(s.keySpec, spec.keySpec))
    if (current?.built === true) {
      logger.log(`[db-indexes] already built: ${specLabel(spec)}`)
      continue
    }
    logger.log(`[db-indexes] building ${specLabel(spec)} ...`)
    try {
      const name = await db.collection(spec.collection).createIndex(spec.keySpec, spec.options)
      applied.push({ collection: spec.collection, name, keySpec: spec.keySpec })
      logger.log(`[db-indexes] built ${specLabel(spec)} as "${name}"`)
    } catch (err) {
      failed.push({ collection: spec.collection, keySpec: spec.keySpec, error: err })
      logger.warn(`[db-indexes] FAILED ${specLabel(spec)}: ${err.message}`)
    }
  }
  return { applied, failed }
}

/** The `collection:name` a deferred spec is addressed by in `--only` (the name createIndex gives it by default). */
export const deferredSpecId = spec => specLabel(spec)

const matchesOnly = (spec, only) => specLabel(spec) === only

/**
 * Log one `[db-indexes] deferred: N built, M pending[, K unknown] (names)` line.
 * It reads and reports; it NEVER builds (LIN-3811). Building is
 * `scheduleDeferredIndexBuild`'s job (LIN-3865), kept apart so this stays read-only.
 */
export async function reportDeferredIndexes(db, { logger = console } = {}) {
  const state = await deferredIndexState(db, { logger })
  const built = state.filter(s => s.built === true).length
  const pending = state.filter(s => s.built === false)
  const unknown = state.filter(s => s.built === 'unknown')
  const names = [...pending, ...unknown].map(s => specLabel(s))
  logger.log(
    `[db-indexes] deferred: ${built} built, ${pending.length} pending` +
    `${unknown.length ? `, ${unknown.length} unknown` : ''}${names.length ? ` (${names.join(', ')})` : ''}`
  )
  return state
}

/** Delay before the server's post-listen deferred build, so it does not compete with a deploy handover (two containers overlap; LIN-3865). */
export const DEFERRED_BUILD_DELAY_MS = 60_000

/**
 * The server's post-listen deferred build (LIN-3865): after `delayMs`, ONCE,
 * run `applyDeferredIndexes` over whatever is still pending. Not a scheduler:
 * a one-shot timer, so a spec that fails is logged and retried on the next
 * boot, never looped. The timer is `unref`'d so it cannot hold the process
 * open; the caller must still `cancel()` it on graceful shutdown, because the
 * drain can outlast the delay and `unref` alone would let a build start
 * mid-drain. `cancel` stops a build that has not started; one already running
 * is left to finish or fail and be logged.
 *
 * Returns synchronously and never throws or rejects, so the `app.listen`
 * callback cannot be broken by it and neither boot nor `/health` waits on it.
 * `done` is for a caller that does want to know when the build is over (the
 * tests, LIN-3985): it resolves to `applyDeferredIndexes`' result, to
 * `undefined` if the build failed (already logged), or to `null` if `cancel`
 * stopped it before it started. It never rejects.
 *
 * @param {object} [opts]
 * @param {number} [opts.delayMs] - injectable so tests pass 0 or mock timers
 * @returns {{cancel: () => void, done: Promise<{applied: object[], failed: object[]}|undefined|null>}}
 */
export function scheduleDeferredIndexBuild(db, { logger = console, delayMs = DEFERRED_BUILD_DELAY_MS } = {}) {
  let started = false
  let settle
  const done = new Promise((resolve) => { settle = resolve })
  const timer = setTimeout(() => {
    started = true
    // The async wrapper turns a synchronous throw (an unreadable db handle)
    // into a rejection that the same catch logs.
    const build = (async () => applyDeferredIndexes(db, { logger }))()
    build.catch((err) => {
      logger.error(`[db-indexes] deferred-index build failed — pending specs retry on the next boot: ${err.message}`)
    }).then(settle)
  }, delayMs)
  timer.unref?.()
  return {
    cancel: () => {
      clearTimeout(timer)
      if (!started) settle(null)
    },
    done
  }
}
