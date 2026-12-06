# Wiring

Area notes for `wiring` in the registry. Format and rules: README.md.

## Lessons

- Production-only safety reads one signal, `lib/deployment-mode.js` (`isProduction`, `isTestMode`, `testRoutesEnabled`),
  never `NODE_ENV` itself (LIN-4679, LIN-4583). The class grew one site per ticket, and each direct read switched off
  silently when the mode was unset or misspelt, sealing credentials under the published key. The module refuses an
  ambiguous mode, and `tests/unit/deployment-mode-guard.test.js` fails on a new direct read: a new check calls the module;
  a test-mode shortcut moved onto `isTestMode` lowers its census row.
- An operator script that opens a stored credential resolves the credential key, and so the mode: it refuses an
  unset `NODE_ENV` (LIN-4679) instead of silently opening under the development key. Its usage line names
  `NODE_ENV=production` and the key, as `scripts/revert-connection-backed.js` does. A script that only reads envelope
  form (`scripts/purge-plaintext-credentials.mjs`) needs neither; check by running it with no `NODE_ENV`.
- A ticket's task is made through one seam, built once in `server.js` (`taskForTicketAt`, LIN-4501) over the checked
  writer (`lib/records/writes.js` `taskOfTicket`) with `askedOf` (`lib/asked-of.js`). The dispatch seat and the take
  fallback share it. A new place that needs a ticket's task calls it; it does not build another `createRecordWrites`,
  which would be one more wiring of the pipeline with its own `askedText`. The first writer of `asked` decides it for good.
- A new top-level `const` in `server.js` built from a factory needs a row in `tests/fixtures/key-state-census.json`
  (`tests/unit/key-state-census.test.js`). A local run of the area's own tests misses it; run the census too.
- Unit tests read `server.js` as text, far from the code they pin, and only CI runs them all. About thirty slice
  `fetchAndPrepareProjects` from its exact signature line to the first `\n}\n` and run it in a vm with stubbed imports
  (`tests/unit/lin-3774-fetch-and-prepare-projects-secondary-binding.test.js`): LIN-4648 split it into three top-level
  functions and the slice held only the composer. LIN-4643 changed a `resolveAssigneeSelection` call and missed
  `tests/unit/lin-4119-backlog-page.test.js`. Route handlers run in vm sandboxes
  (`tests/unit/lin-2550-assignee-label-tracks-applied-filter.test.js`) need a stub for each new helper they call. Before
  pushing a `server.js` change, grep `tests/unit` for the function's name and the old call text and run every hit; keep a
  sliced function's body in the one function (nest a helper inside it). Or put the helper after it, above the docstring
  that ends the slice, with `//` comments only, since a `/**` there ends some slices early (LIN-4644: `meIsStoredNameOnly`
  and `canFilterByMeFor` ride in every `resolveAssigneeSelection` slice that way).
- Every layer mounted after `signedOutGate` is behind default-deny: a signed-out request reaches it only when
  `lib/public-routes.js` names the route (LIN-4683). A layer mounted above the gate can answer a signed-out request
  for any path, so `tests/unit/lin-4640-signed-out-route-census.test.js` pins that list in order (`PRE_GATE_LAYERS`
  in `tests/unit/lib/signed-out-routes.js`). Mount a new layer below the gate; one that must sit above it joins that
  list with what it answers. "Signed in" is one test, `isSignedIn` in `lib/public-routes.js`: the gate and PAT
  auto-login just above it (`lib/pat-session.js`) both ask it, since a session PAT leaves alone must be one the gate
  passes. A new reader asks it too; the LIN-4683 build first spelled it twice.
- `trust proxy` is `PROXY_HOPS` (`lib/client-address.js`): Railway is two hops (socket peer, then an edge hop that changes
  per request), so 1 made `req.ip` the edge hop and every per-address limiter keyed on nothing. The 5-an-hour cap on
  `POST /workspace/new` failed live twice and was blamed on replicas production does not run (LIN-4687). Its startup line
  "address from a forwarded header" was true and proved nothing: a count one short still reads one. Prove a key against
  Railway's HTTP-log `srcIp` or the once-a-process `X-Real-IP` line, never from code; a test app sets `PROXY_HOPS` and
  sends `viaRailway` (`tests/fixtures/railway-edge.js`).
- "Me" on the assignee filter has one rule, `canFilterByMeFor` and `resolveAssigneeSelection` in `server.js`. Declaring
  `viewer` on a provider turns Me on there unless the provider says its viewer is not the signed-in person. Jira's is the
  credential holder, so Me is the stored sign-in name only (LIN-4644). GitHub's is the App's bot, which declares
  `viewerIsSignedInPerson: false`, so it offers no Me (LIN-3092; only an E2E caught the bot as Me).
- A workspace leaves a session only through `removeWorkspace(session, id, cause)` (`lib/workspace.js`), and the cause is
  a literal at the call: `'lost'` for a credential failure in `server.js` (the account-workspace edge stays live, so a
  later restore may bring it back), `'removed'` only where the person removed it, after `markRemovedForGroup` has marked
  the edge. Never infer a removal from a Connection being gone: GitHub's is never released. The census
  `tests/unit/lin-4700-remove-workspace-cause-census.test.js` fails a drop that names neither (LIN-4700).
- An automatic sign-in above `signedOutGate` (PAT, local: `lib/local-sign-in.js`) mints a session only on a request
  another site cannot cause: `GET`/`HEAD` with `Sec-Fetch-Site` absent, `none` or `same-origin`
  (`mayStartAutomaticSession`, `lib/local-sign-in.js`, called by both), and skips the same paths (`skipsAutomaticSignIn`,
  `lib/guest-task-path.js`). LIN-4613's plan
  first signed in any cookieless request, so a form on another website would have posted as the owner
  (finding-3232e195). `SameSite=Lax` guards only requests that carry a cookie.
