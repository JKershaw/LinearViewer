# Auth, accounts & workspaces

Area notes for `auth-accounts-and-workspaces` in the registry. Format and rules: README.md.

## Lessons

- To retire a logged workspace setting, take it out of `SETTINGS` in
  `lib/workspace-change-log.js` and keep its words in `summarizeWorkspaceEntry`. Its old rows
  then still read, are not undoable, and `undo` refuses them before `readCurrent` or `apply`
  runs. Removing only the Settings undo sink is not enough: the route then writes a workspace
  feature flag. Leave the stored preference unread; don't migrate it (LIN-4393).
- The GitHub install-flow routers (`lib/github-install-flow.js`) are pinned byte for byte, rendered pages included
  (`tests/unit/github-install-flow-golden.test.js`, `tests/fixtures/github-install-flow-golden.json`). A picker change
  in `lib/render-pages.js` passes the render tests and fails this one in CI: regenerate with
  `UPDATE_GITHUB_INSTALL_FLOW_GOLDEN=1` and check the diff is only yours (LIN-3192).
- A fresh-workspace POST (`routes/held-connection.js` held `mode=new`, `routes/github-auth.js` link) can arrive twice
  for one pick. The pickers' `data-submit-once` (`public/form-behaviours.js`) stops a double click only; no-JS, retries
  and two tabs still reach the server twice, and each run makes its own container, owner edge and referent (LIN-3192,
  server side left open by decision). Code there must not assume one POST per pick.
- "PAT mode is on" is one test, `patToken` in `lib/pat-session.js`, asked by the middleware, the production boot
  refusal (`assertNoPATInProduction`, LIN-4073) and `server.js`, so production refuses exactly what would sign a
  visitor in as the token's owner. A new reader of LINEAR_ACCESS_TOKEN calls `patToken`, never the env var
  (`tests/unit/lin-4073-pat-production-guard.test.js` enforces it in `server.js`). A test booting `server.js` uses
  `tests/unit/helpers/server-boot.js` and points `DOTENV_CONFIG_PATH` at a missing file, so no `.env` token leaks in.
- A per-workspace map in `lib/user-preferences.js` that one request may write beside another (the team and assignee
  filters) goes through `setWorkspaceMapEntry`, one key per write: two overlapping whole-document read-merge-writes for
  one account lose one (LIN-4643). The urlKey becomes a dotted path, so it must pass
  `validateWorkspaceUrlKey`. A map that keeps a person's data under a workspace key also joins `PREFS_MAPS` in
  `lib/account-erasure.js` and the maps in `scripts/dry-run-urlkey-duplicates.mjs`; their tests catch a missing map only
  when the seed carries it, so seed it. Test the store on `tests/fixtures/mango-tmpdir.js`: an inline double doing
  `Object.assign(doc, update.$set)` stores a dotted key literally.
- A conditional write or delete on a stored credential (`lib/owner-credential-store.js`, `lib/connection-store.js`)
  filters on the stamp of the record the caller read, built by that store's expectation helper
  (`ownerCredentialExpectation`, `connectionExpectation`), never on a secret value: encryption re-forms a secret on
  every write, so a value filter misses and the rotated token is lost. A new write that
  replaces a credential mints a stamp (`mintCredentialStamp`); a marker or referent write must not, or a refresher
  loses its own CAS. Test it on `tests/fixtures/mango-tmpdir.js` behind the sealed collection in
  `tests/unit/lin-4659-revision-stamp-cas.test.js`, where a value filter cannot match; a byte-identity comparison
  ignores `stamp` like a timestamp (LIN-4659).
- Pending pick state in the session (`jiraPending`, `routes/jira-auth.js`) is dropped whole on every exit that answers
  without finishing the pick, via `abandonPendingPick`: a pick missing one field can be resumed by a re-POST, and a Jira
  login then finished with no refresh token (LIN-2642). A new exit calls it, tested in
  `tests/unit/lin-1890-jira-entry-layer.test.js`. A new token carrier sets `createdAt` and joins `PENDING_CARRIERS`
  (`lib/session-codec.js`) or lives 30 days (LIN-4662).
- A `sessions` row is read or written only through `lib/session-codec.js` (`readSessionRows`, `writeSessionContent`
  and friends; enforced by `tests/unit/lin-4660-session-codec-census.test.js`). Keep each reader's
  expiry rule: a sweep passes its tick time as `now`, and `resolveWorkspaceAccess` passes `includeExpired`, as it scanned
  before. Several tests run server.js function bodies in a `node:vm` context with named collaborators
  (`tests/unit/lin-3126-proxy-harness.js` and four more); a new name in those bodies must be injected there too, or
  they fail with an unreachable store, not a missing name (LIN-4660). `sanitizeSessionForPersist` lives only in the
  codec: a moved helper takes its importers with it, never a re-export left behind.
- Advice for a failed source names a control Settings › Sources really has, chosen by the provider's declared
  `addProvider` facts, never by name: `sourceNoticeRemedy` (`lib/render.js`). Settings has no "reconnect" for a source,
  Add refuses a second source of a kind, and re-linking a legacy binding keeps it legacy, so only Remove then Add
  converts it (Linear's add makes a new workspace, so Linear gets Make active). LIN-3826 named a control that does not
  exist; `tests/unit/lin-3826-legacy-secondary-remedy.test.js` checks the words against the page.
- A stored provider credential (`owner-credentials` token/refreshToken, `connections` credentials.token,
  `user-preferences` openRouterApiKey, any secret-named field of a `sessions` row) is an envelope bound to its
  collection, `_id` and field (`lib/credential-envelope.js`): a copy to another row never opens and reads as absent.
  Tests seed and read raw rows via `tests/unit/helpers/stored-credentials.js` (`sealSessionRow` for sessions), never
  plaintext or stored bytes (LIN-4662). A new secret field joins its store's
  seal and open in the same change; purge and test by the store's collection constant, never a second literal (LIN-4661).
- An add-source lane never calls `establishAccount`: it links a sign-in identity, so another's API token claims their
  login (LIN-4678). Take the account from `resolveSessionAccount` (`lib/account-session.js`), refuse first, and
  write the edge and registry row after the credential lands.
