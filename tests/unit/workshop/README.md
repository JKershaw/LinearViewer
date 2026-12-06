# tests/unit/workshop/

Unit tests whose **subject is private material**: the survey notes, the papers' frozen evidence, the
Stability Review declaration, the real Archive and Library shelves, anything under a workshop-only
root (`tests/unit/lib/workshop-roots.js`).

- They run in the workshop's CI: every unit-test command names `tests/unit/workshop/*.test.js`
  beside `tests/unit/*.test.js` (`tests/unit/workshop-test-home.test.js` holds that).
- The export manifest carries this folder `out` (asked of LIN-4754, finding-f1ba6ad6), so the public tree has none of them. There the glob
  matches nothing and `node --test` passes on that. Add no skip-when-missing logic.
- A test belongs here only when its subject stays private. A test of shipped code that also checked a
  private file is split: the private checks come here, the rest stays in `tests/unit/`.
- Files sit at the top level and end `.test.js`: the glob is not recursive.
