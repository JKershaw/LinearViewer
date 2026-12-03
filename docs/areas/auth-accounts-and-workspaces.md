# Auth, accounts & workspaces

Area notes for `auth-accounts-and-workspaces` in the registry. Format and rules: README.md.

## Lessons

- To retire a logged workspace setting, take it out of `SETTINGS` in
  `lib/workspace-change-log.js` and keep its words in `summarizeWorkspaceEntry`. Its old rows
  then still read, are not undoable, and `undo` refuses them before `readCurrent` or `apply`
  runs. Removing only the Settings undo sink is not enough: the route falls back to writing a
  workspace feature flag. Leave the stored preference unread; don't migrate it (LIN-4393).
- The GitHub install-flow routers (`lib/github-install-flow.js`) are pinned byte for byte, rendered pages included
  (`tests/unit/github-install-flow-golden.test.js`, `tests/fixtures/github-install-flow-golden.json`). A picker change
  in `lib/render-pages.js` passes the render tests and fails this one in CI: regenerate with
  `UPDATE_GITHUB_INSTALL_FLOW_GOLDEN=1` and check the diff is only yours (LIN-3192 found it in CI).
- A fresh-workspace POST (`routes/held-connection.js` held `mode=new`, `routes/github-auth.js` link) can arrive twice
  for one pick. The pickers' `data-submit-once` (`public/form-behaviours.js`) stops a double click only; no-JS, retries
  and two tabs still reach the server twice, and each run makes its own container, owner edge and referent (LIN-3192,
  server side left open by decision). Code there must not assume one POST per pick.
- A per-workspace map in `lib/user-preferences.js` that one request may write beside another (the team and assignee
  filters) goes through `setWorkspaceMapEntry`, one key per write: two overlapping whole-document read-merge-writes for
  one account lose one (LIN-4643, reproduced on real MangoDB). The urlKey becomes a dotted path, so it must pass
  `validateWorkspaceUrlKey`. A map that keeps a person's data under a workspace key also joins `PREFS_MAPS` in
  `lib/account-erasure.js` and the maps in `scripts/dry-run-urlkey-duplicates.mjs`; their tests catch a missing map only
  when the seed carries it, so seed it. Test the store on `tests/fixtures/mango-tmpdir.js`: an inline double doing
  `Object.assign(doc, update.$set)` stores a dotted key literally.
