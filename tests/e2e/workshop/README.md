# tests/e2e/workshop/

Playwright specs whose **subject is private material**, such as the real Archive and Library
shelves.

- Playwright's `testDir` (`./tests/e2e`) is recursive, so specs here run with no config change
  (`tests/unit/workshop-test-home.test.js` holds that).
- The export manifest carries this folder `out` (asked of LIN-4754, finding-f1ba6ad6), so the public tree has none of them. Add no
  skip-when-missing logic.
- A spec belongs here only when its subject stays private. A spec of a shipped page that also
  checked private content is split: the private checks come here.
