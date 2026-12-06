# Other features

Area notes for `other-features` in the registry. Format and rules: README.md.

## Lessons

- This area is the `^lib/` catch-all: a file lands here when no earlier pattern names it.
  A new production file belongs in its owning area, given a pattern in the same change,
  checked in `tests/unit/area-map-placement.test.js`. A file here is often homeless, not
  owned.
- `lib/stage-writes.js` is the stage write allowance the proxy enforces: a prompt telling a stage not to write
  something holds only if the stamp refuses it too. A stage run's `work` token (`isStageRunToken`: a dispatch mint
  that names its run) is refused `createComment`, since its report is records; a Periodical's report is a record
  too (LIN-4533), so the rule can sit on `work` and needs no second stamp.
- When a producer retires, its readers keep their inputs and read them as false forever, and no test fails.
  `lib/task-state.js` kept a `taskScan` fact after the scan was the last thing that could set it (LIN-4540).
  Before deleting a writer, grep for the facts and fields that only it fed, and delete them with it.
- Markup a browser module repaints carries every label it can show, drawn by the server; the module sets numbers and toggles
  which label shows, never writing words (Waiting on you's header in `lib/waiting-section.js`, read by `public/app.js`).
  LIN-4552's first pass wrote "show N more" in both files: one rule spelled two ways.
- A page copy (`lib/task-facts-holder.js`, LIN-4648) is one person's tracker read: everything that fills, waits on or
  serves it is keyed by its entry key (urlKey, accountId, resolved team), never by workspace alone. A tracker write made
  through Harbour calls `workspaceChanged` (`lib/tracker-changes.js`) after it lands, or a stale copy is served;
  `tests/unit/lin-4648-write-sites.test.js` fails a write site that does not. A test that holds a fetch open gives its
  wait a deadline: the unit runner has no test timeout, so a wrong wait hangs the run instead of failing it.
- Moving a record kind off a surface leaves its readers' inputs behind. When LIN-4709 took notes off Home's Waiting
  (`lib/waiting-section.js`), `openFindingsFor` (`lib/open-questions.js`) still built a `lead` and a title-only lookup branch
  only Home read, and the cross-surface walk (`tests/fixtures/question-walk.js`) still seeded 36 notes that no walked page
  showed, so its raw-text and 390px scans passed while covering nothing. Delete what only the old surface read, and move the
  walk to the new surface in the same change.
