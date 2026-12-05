# Auth, accounts & workspaces

Area notes for `auth-accounts-and-workspaces` in the registry. Format and rules: README.md.

## Lessons

- To retire a logged workspace setting, take it out of `SETTINGS` in `lib/workspace-change-log.js` and keep its words
  in `summarizeWorkspaceEntry`: old rows still read, and `undo` refuses them before `readCurrent` or `apply`. Removing
  only the Settings undo sink lets the route write a feature flag. Leave the stored preference unread; don't migrate it (LIN-4393).
- The GitHub install-flow routers (`lib/github-install-flow.js`) are pinned byte for byte, pages included
  (`tests/unit/github-install-flow-golden.test.js`, `tests/fixtures/github-install-flow-golden.json`). A picker change
  in `lib/render-pages.js` passes the render tests, fails this one in CI: regenerate with `UPDATE_GITHUB_INSTALL_FLOW_GOLDEN=1` and check the diff is only yours (LIN-3192).
- A fresh-workspace POST (`routes/held-connection.js` held `mode=new`, `routes/github-auth.js` link) can arrive twice
  for one pick. The pickers' `data-submit-once` (`public/form-behaviours.js`) stops a double click only; no-JS, retries
  and two tabs still post twice, and each run makes its own container, owner edge and referent (LIN-3192, server
  side left open by decision). Code there must not assume one POST per pick.
- "PAT mode is on" is one test, `patToken` (`lib/pat-session.js`), asked by the middleware, the production boot refusal
  (`assertNoPATInProduction`, LIN-4073) and `server.js`, so production refuses exactly what would sign a visitor in as
  the token's owner; call it, never LINEAR_ACCESS_TOKEN (`tests/unit/lin-4073-pat-production-guard.test.js`). A test booting `server.js` uses
  `tests/unit/helpers/server-boot.js` and a missing `DOTENV_CONFIG_PATH`: no `.env` leaks in.
- A per-workspace map in `lib/user-preferences.js` (team, assignee filters) is written via `setWorkspaceMapEntry`, one
  key per write: whole-document read-merge-writes overlap and lose one (LIN-4643). The urlKey is a dotted path, so it
  passes `validateWorkspaceUrlKey`. A map of a person's data joins `PREFS_MAPS` (`lib/account-erasure.js`) and
  `scripts/dry-run-urlkey-duplicates.mjs`, whose tests miss it unless the seed carries it. Test on
  `tests/fixtures/mango-tmpdir.js`: an `Object.assign(doc, update.$set)` double stores a dotted key literally.
- A conditional write or delete on a stored credential (`lib/owner-credential-store.js`, `lib/connection-store.js`)
  filters on the read record's stamp (`ownerCredentialExpectation`, `connectionExpectation`), never a secret: encryption
  re-forms a secret on every write, so a value filter misses and the rotated token is lost. Replacing a credential mints
  a stamp (`mintCredentialStamp`); a marker or referent write must not, or a refresher loses its CAS. Test on
  `tests/fixtures/mango-tmpdir.js` behind the sealed collection (`tests/unit/lin-4659-revision-stamp-cas.test.js`); a
  byte-identity comparison ignores `stamp` like a timestamp (LIN-4659).
- A pending pick (`jiraPending`, `routes/jira-auth.js`) is dropped whole on every exit not finishing it
  (`abandonPendingPick`): half-dropped, a re-POST resumes with no refresh token (LIN-2642). A carrier sets
  `createdAt` and joins `PENDING_CARRIERS` (`lib/session-codec.js`) or lives 30 days (LIN-4662). Its refresh token is
  stored only at the accepted pick, keyed `stagingAccountId`: sooner, a refusal leaves an unread one (LIN-4692).
- A `sessions` row is read or written only via `lib/session-codec.js` (census
  `tests/unit/lin-4660-session-codec-census.test.js`). Keep each reader's expiry rule: a sweep passes its tick as `now`,
  `resolveWorkspaceAccess` passes `includeExpired`. Tests running server.js bodies in `node:vm`
  (`tests/unit/lin-3126-proxy-harness.js` and four more) need a new name injected, or fail as an unreachable store
  (LIN-4660). A helper moved into the codec takes its importers along, leaving no re-export.
- Advice for a failed source names a control Settings › Sources really has, chosen by the provider's `addProvider`
  facts, never by name (`sourceNoticeRemedy`, `lib/render.js`): no "reconnect", Add refuses a second source of a kind,
  a legacy re-link stays legacy, so only Remove then Add converts (Linear: Make active) (LIN-3826; `tests/unit/lin-3826-legacy-secondary-remedy.test.js`).
- A stored provider credential (`owner-credentials` token/refreshToken, `connections` credentials.token,
  `user-preferences` openRouterApiKey, a `sessions` row's secret-named fields) is an envelope bound to its collection,
  `_id` and field (`lib/credential-envelope.js`): copied to another row it never opens. Tests seed and read raw rows via
  `tests/unit/helpers/stored-credentials.js` (`sealSessionRow`), never plaintext (LIN-4662). A new secret field joins
  its store's seal and open in the same change; purge by the collection constant (LIN-4661).
- An add-source lane never calls `establishAccount`: it links a sign-in identity, so another's API token claims their
  login (LIN-4678). Take the account from `resolveSessionAccount` (`lib/account-session.js`), refuse first, and
  write the edge and registry row after the credential lands.
- OAuth state (nonce, stamp, intent) goes only via `lib/oauth-state.js` (census
  `tests/unit/lin-4691-oauth-state-census.test.js`). A callback runs `takeOAuthState` before any provider `?error=`
  text; it consumes, pass or fail, and refuses 30 minutes after begin, so no exit clears it, and a later request (the
  Jira pick) must not: that drops a newer round trip from another tab. Only GitHub first-time connect re-arms (LIN-4691).
- A form posting to `POST /workspace/new` uses the one spec, `lib/components/local-workspace-form.js` (a census
  fails a sixth form). Its nonce never enters the session: a signed-out page view saves no row. A signed-out
  limiter uses `sharedRateLimit` (`lib/rate-limit-store.js`): it survives a deploy; a census fails a stray `rateLimit(` (LIN-4687).
- Session workspaces are rebuilt from the account (`lib/account-workspace-restore.js`) from edge, registry row,
  referent: a removal must `markRemovedForGroup` or it returns everywhere; an emptied session survives by
  `emailsKeepSession`, not `emails.length` (LIN-4701).
