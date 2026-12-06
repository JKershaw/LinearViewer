# Platform & plumbing

Area notes for `platform-and-plumbing` in the registry. Format and rules: README.md.

## Lessons

- A browser library served from `node_modules` is audited at the version the lockfile
  resolves, not at the version its bundle embeds. `lib/vendor-assets.js` serves the
  Chart.js bundle, which inlines `@kurkle/color` 0.3.2 while the lock
  installs 0.3.4, so `npm audit` checks a copy the browser never runs. When you change what
  this file serves, check the embedded versions in the served file (its banner and inlined
  dependencies), not only `package-lock.json`. (Dependency & Supply-Chain Review, 10 Nov.;
  `docs/reviews/dependency-supply-chain-review-2026-11-10.md`)
- A served-path boundary (`lib/vendor-assets.js`) is tested two ways, never by a probe list alone. Its structure: the
  router holds exact routes only, one per allow-listed URL, with no `use()` mount. And raw requests: `fetch` collapses
  dot segments before it sends, so a traversal probe over `fetch` really asks for the root server.js and proves nothing.
  `tests/unit/shared-modules.test.js` sends them with `node:http`. LIN-4471's review found that a static mount of the
  repo root passed every probe the list did not name; the structure test is what catches it.
- The code censuses that read `tests/unit/helpers/shipped-sources.js` list files with `git ls-files`, so a new file is
  invisible to them until it is added. Run them after `git add`, not only on the working tree: a plan-heading leaf
  module LIN-4502 added passed a comment-kind census while untracked and failed once committed (that census is
  retired, LIN-4520).
- A retirement census holds only the words each piece remembered to add. At a slice's close, diff the exports its
  pieces deleted (`git diff <base>..HEAD`, lines opening `-export`) against `RETIRED`: LIN-4543 found seven words gone
  from the tree with no row keeping them gone (`tests/unit/lin-4529-retirement-census.test.js`). A row for a generic
  name catches future honest uses too, so keep those out and say why.
- A count that a gate reads is a database document, never module memory: a deploy resets memory and no other instance
  sees it. LIN-4624's first build kept a process-local old-name count that met "counts old-name use" in letter and gave
  R4's 7-day gate nothing to read; the durable count it moved to retired with the names (LIN-4627).
- A wire-name rename is taught only when every rendered prompt says the new name. The autopilot kickoff embeds
  `docs/autopilot-operating-manual.md`, and `docs/worker-lane-prompt.md` is a prompt too; a grep of `lib/` misses
  both: read the rendered text (LIN-4624, finding-6dd81a65).
- Retiring a shared table: its importers are not all its users. LIN-4633 deleted the retired wire-names table and
  edited every test that imported it, yet eleven tests still asserted the old name inline (`'sessionId' in …`), so one
  rule ended up spelled two ways. Sweep the whole tree for the pattern the table stood for, not only `import` lines.
- A delete that a setting can switch on fails safe toward keeping. It is a scoped method that takes the workspace and a
  cutoff and deletes nothing without both (`PromptTraceStore.deleteOlderThan`), run from its own block in
  `lib/hourly-cleanup.js`; an unreadable, unlisted or malformed value means keep, never a default that deletes. The
  evidence stores still have no collection-wide `cleanup()` (`tests/unit/server-lifetime-retention-wiring.test.js`), and a
  shorter default would delete existing rows on deploy, so it is the team's call, not a builder's (LIN-4638).
- A sweep in `lib/hourly-cleanup.js` that deletes a person's rows goes through `deleteInventoryRows`
  (`lib/account-erasure.js`), deletes the row it selects on last so a stopped delete is finished next tick, and keeps on
  any unreadable value. That is the only name the server may take from the erasure module: its queue cancel is exempt
  from the runner census only while no session reaches it, and `tests/unit/account-erasure.test.js` fails on any other
  importer. The plan for LIN-4686 put the shared delete there without seeing that guard; the test caught it.
- A secret masker checks the text a reader sees, not the source. `secretRangesIn` (`lib/mask-secrets.js`) also scans the
  text with its markdown backslash escapes removed and maps each hit back over the original; Jira escapes every `_`, so
  seven token shapes reached `/t/` guests whole (LIN-4676). A new transform between source and reader goes into that one
  core, never a caller. The escape rule is spelled once, `lib/utils/markdown-escapes.js`, shared with the Jira codec.
- Every source file opens with the SPDX licence line (second under a shebang; LIN-1651). A reader that compares a
  source file's bytes, size or line numbers skips that one line, spelled by `HEADER_BY_EXT` in
  `scripts/codemods/add-spdx-header.mjs`, and never drops the file from `tests/unit/licence.test.js`'s walk.
  That walk warns rather than fails on an untagged file, because work lands on main faster than files are tagged
  (decision-331202b0). The public tree's guarantee is the export: `buildStage` (`scripts/export/stage.mjs`) tags
  every covered file it stages, by `isCoveredPath`. A coverage change goes in that one rule, never in a second list.
  A new production dependency's licence must be on that test's allow-list: a copyleft or missing licence is John's
  decision, not an allow-list edit.
- The npm package (`npx @jkershaw/harbour`) runs from any folder with its dependencies hoisted beside it. Find a file
  from `import.meta.url` (`PACKAGE_ROOT` in `server.js`), never the cwd or `<root>/node_modules`: both broke the
  boot (LIN-4613). A doc read lazily degrades silently when `files` misses it: list it in `REQUIRED_FILES`
  (`scripts/pack-smoke.mjs`); `npm run test:pack` proves the tarball.
- `.github/workflows/test.yml` has a strict reader besides GitHub: the export tests gate
  (`scripts/export/tests-gate.mjs`) reads each test step's command and env and refuses one it cannot
  run as written. Run `tests/unit/export-tests-gate.test.js` with any workflow change, not only
  `tests/unit/ci-workflow.test.js`: LIN-4744's random Mongo port put an expression in a step's env,
  which would have refused every release; the gate now exempts only the keys it supplies itself.
