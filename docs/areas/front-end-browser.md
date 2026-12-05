# Front end: browser code

Area notes for `front-end-browser` in the registry. Format and rules: README.md.

## Lessons

- A page script's second request keeps the poll's discipline: coalesce every reason into one fetch per window, and stop
  when the poll stops (hidden tab, 401, revoked link). `createTimelineRefresher` (`public/task-page.js`, LIN-4405)
  is the pattern; a running chip changes the poll's track about once a minute, so "fetch when it changes" alone repeats.
  Done reads once more first (`finish`): the poll that says done carries the last change, and stopping drops it.
- A question card has one host per page: Observation's Runs tab only counts them, the Questions tab draws them
  (`public/observation.js`, LIN-4553). Two hosts left stale nodes (LIN-4541) and pushed the runs off the screen.
- Task-page CSS is phone-first at `min-width: 600px` (only the listed breakpoints pass `tests/unit/ui-authorities.test.js`),
  with `--font-size-*` tokens and no new mono selector (`tests/unit/lin-4107-type-sizes.test.js`).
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
- The bridge is at zero (LIN-4463 piece 5): no module writes a global for classic scripts, except a declared e2e hook
  (`window.refreshWaitingOnYou`) that no classic script reads; `tests/unit/bridge-inventory.test.js` fails on any other
  write, imported modules included. When a classic script still reads a function a converting file declares, move it to
  `public/common.js` or convert the reader first; never bridge it back.
- A module's place in a renderer's script list means nothing: it runs after every classic script, so a classic page
  script listed after it registers its DOMContentLoaded listener first. Check each such page reads nothing the module
  sets up, and witness it in a browser (`tests/e2e/lin-4463-app-module-pages.spec.js`).
- A 390px witness compares each element's `scrollWidth` with its `clientWidth`: an ancestor's `overflow-x: hidden` clips
  text while boxes stay in view. Skip a `pre` (`tests/e2e/lin-4560-transcript-390.spec.js`). Its long text has no break
  point: LIN-4708's had hyphens and passed unwrapped.
- A converted page is tested by plain `import` over the fake DOM (`tests/unit/helpers/import-world.js`), not
  `loadWorld`: each import is a fresh instance, and restoring the world puts every global back. The classic-loader
  census (`tests/unit/classic-loader-census.test.js`) is a ratchet on the suites that still load classic scripts: it may
  only fall. `importWorld` installs only what it is given (no stub `fetch` or clipboard; real timers unless `timers` is
  passed), so an init could reach the network or leave a poll running.
  Test pure exports by a static import (a module pages import touches no global at load, `public/prompt-section.js`, so
  this works); drive an init through one shared world with inert defaults
  (`tests/unit/helpers/task-page-world.js`, LIN-4472), made before the import so the page's DOMContentLoaded listener
  lands on the fake document. The world is the
  real `globalThis`: a suite that collects `timers` flushes with `setImmediate`.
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
- A `<header>` rule in `public/frame.css` loses to `header:not(.page-header)` (`public/style.css`: margin, centring)
  unless it is `header.<class>` (LIN-4631).
- A Settings switch's state (class, `● on`/`○ off` text, `aria-checked`, posted value) lives in
  `lib/components/settings-row.js`, `public/app.js` and `public/settings.js`: change all three (LIN-3919 fixed a
  stale `aria-checked`).
- An `armKeepalive` route sends a late failure as a 200 with `statusCode`: its browser readers use `settledStatus` or
  `flushedFailureStatus` (`public/common.js`; a flushed 201 is success), and it is listed in
  `tests/unit/lin-2712-keepalive-readers.test.js` (LIN-2712).
- Home's filter (`public/home-filter.js`, LIN-4650) re-applies from one MutationObserver on `<main>`, so a new row
  path needs no call; it writes only attributes, or it wakes itself.
