# Web routes (pages & workspace API)

Area notes for `web-routes` in the registry. Format and rules: README.md.

## Lessons

- A read that can fail is never an empty success. In `routes/ship-biscuit.js` every store read
  degrades with `.catch(() => empty)`, which is safe only because those reads are local. The
  tracker read (`fetchWorkspaceIssues`) is a provider fetch: it reports `sourcesUnread`, so a
  Linear outage never reads as a quiet week. With nothing else to report the route answers a
  retryable 502 and saves nothing, since a saved error edition would replace the last good
  one (LIN-4500). Do not copy the neighbours' catch onto a new provider read.
- The test-token workspace's mock issues (`lib/sample-data/mock-data.js`) carry completions 2
  to 28 days old. Any read that counts finished work sees them: a spec that needs nothing
  landed picks a window shorter than two days, as `tests/e2e/ship-biscuit.spec.js` picks "day"
  (LIN-4500).
- The question routes (`routes/question-answers.js`) only bind the request. The order decision, then resume, then
  end lives in `lib/question-answers.js`, and a retry depends on it: it finds the decision by `fixedIdOf` and the
  resume by its marker line (`lib/prompts/question-resume.js`). A new surface calls these routes and composes no
  resume prompt of its own (LIN-4531).
- A request value (`?error=`, a param, a body field) used as a key into a message or lookup table is read own-property
  only (`Object.hasOwn`), through one reader per table: `?error=constructor` once drew `function Object() { [native
  code] }` on Settings, because `routes/settings.js` indexed its table directly in two places. Now `changeErrorText`
  is the only read (LIN-3589), and `ownErrorText` (`lib/oauth-state.js`) reads the Linear OAuth error table (LIN-4691).
  `lib/components/dispatch-no-job.js` (`noJobNoticeOf`, `?no_job_error=` and `?no_job=`) still indexes its tables directly.
- A seed seam in `routes/test.js` that clears account preferences must run after `establishAccount`: each spec opens a
  fresh browser context with no account until that call, and the account is the same on every seed of a urlKey, so a
  clear placed before it never reaches the last spec's choice (LIN-4643 found the team clear had this gap).
- A page that mounts the opened task passes the person's `proxyDefault` to its renderer, which emits it with
  `proxyActiveAttr` (`lib/components/frame.js`, the one spelling; unset means ON): its Copy reads that attribute
  (`ProxyToggle.isActive`). The task page (`routes/task-page.js`) never passed it, so a prompt copied there had no agent
  block and its agent could not reach Harbour's API (LIN-4637).
- The Jira fake behind the test seams is process-wide, and spec files run in parallel, so another file's reseed can
  swap it mid-test. A spec that drives the real Jira sign-in seeds `/test/seed-jira-sign-in` (the sign-in cloud's own
  fake, which no other seed replaces), never `/test/set-jira-session` (`routes/test.js`, LIN-4637).
- A page that draws tracker tasks takes Jira's cut read (`fetchProjects(scope, teamId, { allowCut: true })`, or through
  `fetchAndPrepareProjects` in `server.js`, which always passes it) and draws the one notice from its read
  (`renderReadNotice` and `readCutOf`, `lib/components/read-notice.js`); never words of its own. A reader that cannot show
  the cut leaves `allowCut` off and fails loudly past the cap. `tests/unit/lin-4658-allow-cut-scan.test.js` fails any
  `allowCut` caller it does not list: a new page joins its list with what it draws (LIN-4658).
- A Jira spec whose seed other specs must not see, or that counts Jira requests, seeds `own: true`
  (`seedJiraWorkspace(page, seed, { own: true })`, `tests/fixtures/jira-harness.js`): its own fake, urlKey, account and
  count (`/test/jira-requests?urlKey=`). On the shared default fake `tests/e2e/jira-page-copy.spec.js` failed 3 of 3 runs
  beside `tests/e2e/jira-provider.spec.js` at four workers; drive navigation off the returned urlKey (LIN-4658).
- A route a signed-out visitor can reach needs a row with its reason in `lib/public-routes.js`: the gate there
  (`signedOutGate`, mounted in `server.js`) refuses every other signed-out request, and
  `tests/unit/lin-4640-signed-out-route-census.test.js` boots `server.js`, probes every route with no session (and
  another account's cookie on each workspace key) and fails on an undecided route. The gate decides signed-out only:
  a handler that names a workspace looks it up in the session before acting on either branch: `/remove` once tore
  down the caller's own only workspace whatever key was named (LIN-4640, LIN-4683).
- A `/t/` link's refusals (revoked, expired) are decided in one gate, `resolveScopedRecord` (`routes/task-share.js`), so
  each answers the same 404 on the page, `/state` and `/timeline`. The owner's list words a link by that gate's own
  verdict (`expired` in `shareItem`, at the route's clock); the browser never works expiry out again (LIN-4676).
- A route that changes the session (sign-out, a sign-in start) is served with `servePostOnly` (`lib/post-only-routes.js`)
  and its path joins `POST_ONLY_PATHS` (`lib/components/post-only.js`): the cookie is Lax, so a cross-site link carries
  it on a GET. Lax is not enough on POST either: a cookie-less cross-site POST that writes the session mints a new one
  whose `Set-Cookie` replaces the person's, so `servePostOnly` runs the POST only for a same-origin request (LIN-4682,
  finding-1284b529). Draw its control with `renderActionControl` and hand off to it from a POST with a 307, never a link or a
  302; `tests/unit/lin-4682-post-only-paths.test.js` fails on either (LIN-4682). `servePostOnly` throws at boot
  on a path the list lacks. Its control is a submit button, so a spec naming "the row's submit button" now matches two:
  select by testid.
- Who can take work is `takingWorkOf` (`lib/taking-work.js`): one state per way (Simple Dispatcher, Claude Code
  runner), and `canTakeWork` is the either-one rule run controls call. A route reads them, never an either-one
  test of its own: Settings once said "Runner ready" with only a dispatcher key (LIN-4698).
