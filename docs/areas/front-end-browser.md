# Front end: browser code

Area notes for `front-end-browser` in the registry. Format and rules: README.md.

## Lessons

- A page script's second request keeps the poll's discipline: coalesce every reason into one fetch per window, and stop
  when the poll stops (hidden tab, 401, revoked link). `createTimelineRefresher` (`public/task-page.js`, LIN-4405)
  is the pattern; a running chip changes the poll's track about once a minute, so "fetch when it changes" alone repeats.
  Done reads once more first (`finish`): the poll that says done carries the last change, and stopping drops it.
- A question card has one host per page: Observation's Runs tab only counts them, the Questions tab draws them
  (`public/observation.js`, LIN-4553). Two hosts left stale nodes, pushing runs off screen (LIN-4541).
- Task-page CSS is phone-first at `min-width: 600px` (listed breakpoints only, `tests/unit/ui-authorities.test.js`), with
  `--font-size-*` tokens and no new mono selector (`tests/unit/lin-4107-type-sizes.test.js`).
- The no-build-step rule (`CLAUDE.md`) allows browser sharing (LIN-4446): reading it as a ban made restated copies. Pages become ES modules that import
  what they share (LIN-4471), converted top down, a page module before the files it uses: a module runs after every
  classic script, so it reads any classic global safely; a leaf converted first would need a bridge for its
  classic readers. A lib twin retires when its last classic consumer converts.
- Shared leaves: a shared module is a leaf (it imports nothing and names no browser or Node global,
  `tests/unit/shared-modules.test.js`), served only through the `SHARED_MODULES` allow-list in `lib/vendor-assets.js`,
  one route per file, never by directory (an unlisted file 404s). A page
  imports one by a relative specifier starting ../lib/, and the copies it replaces are removed, not kept under a parity
  test (`lib/time-words.js`, LIN-4472). It resolves alike in browser and Node only because `public/` is
  served at the URL root and stays flat (`tests/unit/front-end-import-layout.test.js`).
- The bridge is at zero (LIN-4463 piece 5): no module writes a global for classic scripts but the declared e2e hook
  (`window.refreshWaitingOnYou`); `tests/unit/bridge-inventory.test.js` fails on any other write, imports included. If a
  classic script reads a converting file's function, move it to `public/common.js` or convert the reader first; never
  bridge it back.
- A module's place in a script list means nothing: it runs after every classic script, so a classic script listed
  after it registers DOMContentLoaded first. Witness that the page reads nothing the module sets up
  (`tests/e2e/lin-4463-app-module-pages.spec.js`).
- A 390px witness compares each element's `scrollWidth` with its `clientWidth` (an ancestor's `overflow-x: hidden` clips
  text while boxes stay in view), skips a `pre`, and uses long text with no break point: LIN-4708's had hyphens and passed
  unwrapped (`tests/e2e/lin-4560-transcript-390.spec.js`).
- A converted page is tested by plain `import` over the fake DOM (`tests/unit/helpers/import-world.js`), not `loadWorld`:
  each import is a fresh instance, and restoring the world puts every global back. The classic-loader census
  (`tests/unit/classic-loader-census.test.js`) may only fall. `importWorld` installs only what it is given (no stub `fetch`
  or clipboard; real timers unless `timers` is passed), so an init can reach the network or leave a poll running. Test
  pure exports by a static import; drive an init through one shared world with inert defaults, made before the import
  (`tests/unit/helpers/task-page-world.js`, LIN-4472). The world is the real `globalThis`: collected `timers` flush with
  `setImmediate`.
- Home answers with a shell and fills from `?load=full` (LIN-4707, `public/app.js` initHomeFill); only a `data-home-fill="done"`
  document is applied. Whatever reads Home's HTML asks for `load=full`; a new tracker-drawn part of Home is drawn in both
  modes, or the parity witness fails (`tests/e2e/lin-4707-home-fill.spec.js`).
- A page module runs while `document.readyState` is already `'interactive'`, before DOMContentLoaded, so it registers
  its DOMContentLoaded listener unconditionally: a `readyState === 'loading'` branch is false under a module. A top-level early return becomes `var mounted = ...` with the rest in `if (mounted) { }`:
  `var` stays module-scoped and function declarations stay hoisted (LIN-4463 piece 3, flight-companion.js).
- A module's exports are its test seams, and a namespace is read-only. A classic getter/setter pair on the export object
  becomes named functions (`public/observation.js`); a `let` read through the
  namespace is live. Keep the old seam's name where it can stay a function; an accessor named after its state gains a
  verb (`openLoopIds` → `getOpenLoopIds`), so a suite changes how it loads, not what it asserts. A
  suite reaches module state through the seam, never a script-scope probe (LIN-4463 piece 4).
- Home's waiting cards are question record cards (`question-record-card`, LIN-4538), and one answered here stays, settled.
  A selector that reads the Waiting set (keys, count, keep-typed, copies) names that card and skips `[data-settled]`;
  one naming only `session-question-card` matches nothing on Home and fails silently (LIN-4538).
- `public/frame.css` loads last: it wins ties, not specificity. `header:not(.page-header)` beats a frame `<header>`
  rule unless it is `header.<class>` (LIN-4631); `.frame-count` greyed the questions count until two classes (LIN-4737).
- A Settings switch's state (class, `● on`/`○ off`, `aria-checked`, posted value) lives in
  `lib/components/settings-row.js`, `public/app.js` and `public/settings.js`: change all three (LIN-3919).
- An `armKeepalive` route sends a late failure as a 200 with `statusCode`: its browser readers use `settledStatus` or
  `flushedFailureStatus` (`public/common.js`; a flushed 201 is success), and it is listed in
  `tests/unit/lin-2712-keepalive-readers.test.js` (LIN-2712).
- Home's filter (`public/home-filter.js`, LIN-4650) re-applies from one MutationObserver on `<main>`, so a new row
  path needs no call; it writes only attributes, or it wakes itself.
