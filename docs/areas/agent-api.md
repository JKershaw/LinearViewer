# Agent API (proxy)

Area notes for `agent-api` in the registry. Format and rules: README.md.

## Lessons

- `proxyLimiter` (`routes/proxy.js`) runs before auth: its key trusts a bearer only once auth
  or the boot seed proved it (`provenCredentials`), or junk bearers get fresh buckets and
  floods reach the token store (LIN-4378). Its numbers are in `lib/proxy-rate-limits.js`, which
  agent text imports; token validity is `rejectionOf` in `lib/proxy-tokens.js` (LIN-4656).
  Limiters skip under `NODE_ENV=test`; tests flip it off
  (`tests/unit/lin-4378-proxy-limiter-per-credential.test.js`).
- A recommend surface must not offer what the verb refuses: a rule for recommend-and-dispatch
  goes in `CODE_ROUTES` (`lib/code-routes.js`, iterated by `codeRouteOf` in `lib/openrouter.js`),
  which GET /recommend (`routes/proxy-compute.js`) and the task page also reach; a descent-arm check (`lib/dispatch-entrance.js`) covers one
  surface, without run facts. A caller's bypass rides the call options (`skipLiveWait`),
  never the recommendation context (LIN-4392).
- `/cost/:identifier` (`routes/proxy-compute.js`) is pinned by frozen baselines. A change to its window or shape
  moves `tests/fixtures/cost-replay/expected-changes.json` (W9 checks paths, not values, so pin moved values in
  `tests/unit/cost-read.test.js`), `tests/fixtures/cost-replay/goldens-lin4197.json` (amend its header with the
  reason; record with `tests/fixtures/cost-replay/record-lin4197.mjs`) and the `docs/passage-runner-prompt.md` drift
  guard. `tests/fixtures/cost-replay/goldens.json` stays the baseline: re-recording it erases the change list (LIN-4404).
- A format check on an optional create or PATCH field refuses (400); it is never the field's
  `present` gate. As a `present` gate it skipped the value, and the write succeeded without it: a
  Jira key or a Linear identifier in `parentId` vanished. Check presence first, then the writable
  contract, then the format (`routes/proxy-writes.js`, LIN-4451 create, LIN-4452 PATCH).
- A typed error reaches a caller only if every route catching it maps it, by class before any message
  test: `refs`/`partial` in the proxy write `SPEC`, each session or feedback catch by hand (create lanes
  answered a bare 500, LIN-4452), `openRouterFailureOf` in `lib/openrouter-error.js`
  (OpenRouter's 401 "User not found." read as `404 Issue not found`, LIN-4615). Pin it at the route boundary
  (`routes/proxy-writes.js`; `tests/unit/lin-4452-create-lane-envelope.test.js`, `tests/unit/lin-4615-openrouter-error-class.test.js`).
- Every proxy write mount names its operation: `requireWriteScope('<op>')` for a readWrite route,
  `requireStageWrite('<op>')` for a grant-gated one, with `<op>` in `STAGE_WRITE_OPS`
  (`lib/stage-writes.js`; the gate is `lib/stage-write-gate.js`). A stamped token is refused any
  operation its allowance does not list, so a route nobody named is refused to a reading
  stage silently, and an unnamed name throws at mount. A new write route adds its operation
  to that list and a row to `CENSUS` in `tests/unit/lin-4468-stage-write-allowance.test.js`, or the
  census fails (LIN-4468); a ticket write also gives its `tie`. Agent text names an allowance and never
  lists its operations: a prose list beside `TICKET_BOUND_OPS` was a second spelling (LIN-4673).
- A token minted for a stage carries its `writes` and ticket, or has a reason not to. Pass both into
  the mint helpers (`lib/proxy-preamble.js`), or read them from the row (`lib/item-stage-stamp.js`).
  A wake, immediate or held, takes the stamp of the session it resumes (the parent), not the reporting
  row (`stampForWakeParent`; a held release reads the producing build's id from the store). A mint
  with neither is unrestricted: right only for a person's own or `custom` mint, listed in
  `tests/unit/dispatch-entrance-mint-sweep.test.js` (LIN-4468). Not a Copy, which leaves the person's
  hands: its `work` token is bound to its ticket (`copyMintOptions`,
  LIN-4673).
- A proxy token records its `origin` and, for a dispatch token, its `passId`, set at mint and copied once by the
  exchange (LIN-4492). A person's mint goes through `personMint()` (`lib/stage-writes.js`), which the census pins to the tokens
  page and the test seams; a bare `origin: 'person'` is ignored. Find every mint by its call (`tests/unit/lin-4492-mint-census.test.js`):
  a helper-name search misses a bare `createToken` (LIN-4468).
  An owner-issued runner or agent grant copy is a `person` credential: it acts as the owner, so a record written with it is filed as
  `person:<owner>` by design, and a comment posted with it is the owner's finding (one person test, `personOfCredential`, LIN-4548). `lib/run-lineage.js` `writerOf` is the pure refusal check; the records routes (`routes/proxy-records.js`,
  LIN-4493) call it, reading the runs from the records store, and a refusal names its reason (403).
- The dispatch factory allocates a row's id before its prompt is finalized (LIN-4492, `lib/dispatch-factory.js`). The prompt and every
  credential minted for the row name it; `addItem` takes that id only as its trusted third argument, never from a body field.
- A new proxy route file adds a row per registration to `tests/unit/proxy-endpoint-inventory-witness.test.js`, or it
  fails (LIN-4493).
- A dispatch credential files records only if its row names a run, so every finalizer passes the factory's `passId`
  to its mint. The feedback autopilot dropped it (`routes/workspace-api-feedback.js`) until LIN-4531 made a fresh kickoff
  start a run (`startsRunRow`, `lib/run-identity.js`). Every `passIdFor` caller passes `followUpTo` too, or a
  kickoff's follow-up reads as a run of its own.
- Records reads log who asked via `proxyAskerOf` (`lib/stage-writes.js`). The brief logs carried ids under a run only
  on its own task: a run's end ends them (LIN-4536).
- Who a credential speaks for is `personOfCredential` (`lib/run-lineage.js`): a new route asks it, never its own origin
  test, and a comment post passes it as `by` to `lib/harbour-comment-post.js`. `proxyAskerOf` is a known copy (LIN-4548).
- A new GET returning tracker text frames its body with `withUntrustedText` (a header on raw bytes) or the read census
  fails (`tests/unit/lin-4680-untrusted-text-census.test.js`, LIN-4680).
