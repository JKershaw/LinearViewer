Scope: GitHub Actions CI, for AI agents checking status with the signed-in `gh` CLI. Moved from CLAUDE.md (LIN-2896); rewritten for `gh` ahead of the repository going private (LIN-4742).

## GitHub Actions CI (for AI Agents)

Check CI with the GitHub CLI, signed in: `gh auth status` must show a logged-in account on the host. The repository goes private (LIN-4606), and GitHub answers anonymous API requests for a private repository with 404, so an unauthenticated `curl` to the REST API reads as "not found", not as a CI result. `tests/unit/docs-ci-status-signed-in.test.js` fails if `CLAUDE.md` or a doc under `docs/` tells an agent to make that call.

Pass `-R JKershaw/LinearViewer` when you are outside a clone of the repo; inside one, `gh` picks the repo up from the remote.

### Check a Pull Request

```bash
# The checks on a PR, by number (inside a clone, plain `gh pr checks` reads the current branch's PR)
gh pr checks 123 -R JKershaw/LinearViewer

# The same, as JSON (the merge gate is the `CI success` check)
gh pr checks 123 -R JKershaw/LinearViewer --json name,state,bucket,link

# Wait for the checks to finish, stopping at the first failure
gh pr checks 123 -R JKershaw/LinearViewer --watch --fail-fast
```

### Check Recent Runs

```bash
# List recent workflow runs
gh run list -R JKershaw/LinearViewer --limit 5 \
  --json databaseId,status,conclusion,headBranch,displayTitle

# Runs for one branch
gh run list -R JKershaw/LinearViewer --branch BRANCH --limit 1 \
  --json databaseId,status,conclusion,url
```

### Check Specific Run

```bash
# Get run status by ID
gh run view RUN_ID -R JKershaw/LinearViewer --json status,conclusion,url

# Get job details for a run
gh run view RUN_ID -R JKershaw/LinearViewer --json jobs \
  -q '.jobs[] | {name, status, conclusion}'

# Logs of the failed steps only
gh run view RUN_ID -R JKershaw/LinearViewer --log-failed
```

### Poll for Completion

```bash
# Block until the run finishes; exits non-zero if it failed
gh run watch RUN_ID -R JKershaw/LinearViewer --exit-status
```

### Status Values

| Field | Values |
|-------|--------|
| `status` | `queued`, `in_progress`, `completed` |
| `conclusion` | `success`, `failure`, `cancelled`, `skipped` (only when completed; empty before) |

`gh pr checks --json` also gives each check a `bucket`: `pass`, `fail`, `pending`, `skipping` or `cancel`.

**Unit job MongoDB**: the `Unit tests` and `Unit tests (proxy, clock +400d)` jobs each run a `mongodb` service, both pinned to `mongo:8.0.32` (production's version) with `GLIBC_TUNABLES=glibc.pthread.rseq=1`. mongo 8.x refuses to start on kernel 6.19 to 7.0.13 (SERVER-121912, LIN-3693), and the runner fleet is mixed (6.8 / 6.17 / 7.0.0). Measured on 7.0.0: with `rseq=1` the refused 8.x images start and take load; `rseq=0` doesn't help (probe run 39302841645, PR #1991). The pin must move with production, for both services. The jobs print `uname -r` so each run records its kernel.

**Note**: CI runs on pull requests targeting `main` and on pushes to `main` (i.e. after a PR merges). The two unit arms (`unit`: keyed, real clock; `unit-proxy`: proxy env, clock +400 days, LIN-4441) run side by side, so a PR's unit wall time is the slower arm, not their sum. The `ci-success` job aggregates the unit, unit-proxy and e2e jobs into a single stable check — require it as a branch-protection status check so automated agents can confirm CI is green before merging.
