# Front end: server-rendered pages

Area notes for `front-end-pages` in the registry. Format and rules: README.md.

## Lessons

- A control a page renders per row (a select or input in each Settings row) needs its own accessible name: a `<label>`, `aria-label` or `aria-labelledby`. A placeholder or a visible word beside it is not enough: Settings › Models drew 86 unnamed (`lib/render-settings.js`, `docs/reviews/design-interface-review-2026-11-08.md`).
- The task page carries money (LIN-4405). A guest sees none: the guest route strips the timeline with `withoutSpend`
  (`lib/task-timeline.js`, a copy, since the page result is cached), and `lib/render-task-timeline.js` never puts a cost
  in an attribute. Any new figure on the page goes through the same strip, and the three-response guest test
  (`tests/unit/task-timeline-page.test.js`) is the gate.
- The task page's desktop grid (`public/task-page.css`, ≥1024px) places every child by `grid-area`. A new section needs
  its own area in the template, or it renders at the top of the page (LIN-4405).
- A landing band (`lib/render-landing.js`) is named beyond its renderer: its `data-testid`, `.lx-*` classes in `public/landing.css`, specs, `public/llms.txt`, the architecture docs, `tests/screenshots/pages/` and comments (LIN-4487). Dropping a `@media` width edits `docs/architecture/ui-pieces.md` (LIN-4649).
- An open question record reaches a page through one reader, `openQuestionsFor` (`lib/open-questions.js`), and one card,
  `renderQuestionRecordCard` (`lib/question-record-card.js`); a new surface uses both and loads `public/question-records.js`
  as a module, never a second card or handler (LIN-4532). A question's `in` is its task RECORD id, not the ticket: a page
  keyed by identifier matches on the row's `ticket` (`ticketOfTask` in `lib/records-store.js`). LIN-4532's first pass
  filtered the task page on `taskId` against `LIN-n` and matched nothing.
- On Home a question card is a `.waiting-question` wrapper, the live merge's unit (`public/waiting-merge.js`, LIN-4549; the
  `.waiting-card` branches are gone). The merge keys a wrapper by its card's question id and takes out one the fragment no
  longer lists unless the one keep-a-card rule holds it (`public/question-records.js` holdsCard), so a refresh never takes out a
  card the person is answering. The card draws its own task line (`lib/question-record-card.js` questionTaskLine): a host passes
  its `taskHref` and any state words, never a second line of its own. Home passes none: its header says "Waiting on you"
  once (LIN-4552). A state word anywhere else comes from `STATE_WORDS` (`lib/task-state.js`), never spelled per page.
- Retiring a page widget, grep `public/` and `lib/` for every class and test id it drew before deleting a rule: another
  surface may borrow it, and a borrowed name then says the wrong thing. The prompt section drew the recap widget's
  `.recap-spinner` and `.recap-error`, and the task page's owner signal (`public/task-page.js`) was a marker named
  for the brief/recap widgets; LIN-4537 renamed them (`.spinner`, `.prompt-error`, `task-page-owner-marker`) and folded
  the Context section's identical `.context-spinner` into `.spinner`, so one rule draws every loading spinner.
- A run waiting on something reads the same words everywhere: "waiting on <what>" from `parkedWait`, which one reader
  builds (`parseParkedWait`, `lib/session-telemetry.js`) from the runner's own lines, matched by exact shape
  (`PARKED_WAIT_SHAPES`). A surface draws `what` and the age (`fmtAge`, `lib/time-words.js`), never its own regex, and a
  runner rewording moves that shape in the same ticket (LIN-4558: a run waiting on a child read as working).
- The run page is pinned byte for byte (`tests/unit/render-run-golden.test.js`). An optional fragment in a run row goes
  on an existing template line, and an `id` only on the rows that need one: LIN-4558's first pass put an empty
  interpolation on its own line and an `id` on every row, and all 24 goldens moved.
- A page sits in the frame by its place key: register it in `lib/places.js` (a place, or a drilled-in page with its
  `parent`), render through `renderFrame` (`lib/components/frame.js`; `tests/unit/frame-census.test.js` fails any page
  drawing its own chrome), and widen `FRAMED` in `tests/e2e/frame-rules.spec.js`. The frame owns the h1, the
  way back, the footer and the tab title, so drop the page's own `renderPageHeader`, back link and footer, and style
  nothing the shared rules already draw: its search fields are the text control (`.token-label-input` in
  `public/style.css`), its way back is the drill-down back link (`.sess-back`), its questions count is Home's needs-you
  tone. LIN-4562's first cut drew all three again in `public/frame.css`. A public page passes no viewer: the request's
  comes through `frameViewerContext`; a body with its own H1 is named by it (`takeFirstH1`, LIN-4567).
- A count drawn twice (rail and band) is updated by one function writing every copy (`updateRulingsBadge`,
  `updateQueueBadge`, `public/common.js`), and polled once, from `public/common.js` (LIN-4568 retired `public/app.js`'s).
- Moving a page onto the frame or retiring its widget leaves edges. The frame owns the page's name: client code that
  hid the body misses the h1 and tab: the revoked-link notice (`goneHandlerFor`, `public/task-page.js`) left the title
  showing (LIN-4563). What existed only for a retired feature goes too, server side included (the `search` home-rows
  kind, rows' `data-search-text`, a constant named for it). Grep the client's `innerHTML =`, `kind=`, `data-*`,
  `document.title` and old chrome classes: Swipe's script retitled the tab, Ship measured the bar (LIN-4564). A 15rem rail
  breaks fixed widths at 1024 (LIN-4565).
- Deleting chrome leaves `toHaveCount(0)` checks on its classes that can never fail again, and labels naming it
  (`lib/feature-defaults.js`, `lib/render-settings-you.js`): grep `tests/e2e/` and the labels for its class and its
  words (LIN-4568).
- The rail's field is the one search field: Home's filter (`public/home-filter.js`, LIN-4650) binds to it, hides by
  `data-filtered-out` (not `.hidden`) and draws no row twice (LIN-4563: a panel hid the desk).
