#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Clean-start hook for a self-hosted Actions runner (LIN-4744).
#
# Why: the E2E job runs in the Playwright container as root, so `npm ci`, setup-node and the
# shard leave root-owned files in the runner's _work (the workspace, _tool, _temp/_github_home).
# A runner keeps its _work between jobs, and the next job on it that runs as the runner user
# fails in actions/checkout's clean with EACCES. GitHub's machines never show it: each job gets a
# fresh VM.
#
# What: before every job, hand every file under this runner's _work that the runner user does not
# own back to it (chown, and u+rwX on anything not a symlink), as root through a throwaway
# container. The runner user is in the docker group already, because the jobs need Docker. It
# deletes nothing: _actions (downloaded before this hook runs), _tool and _temp stay, and
# actions/checkout cleans the workspace as it always does.
#
# Install (docs/runbooks/actions-runner.md): copy it outside the runner and its _work (the runbook
# uses /opt/harbour-ci/clean-work.sh) and set, in each runner's .env:
#   ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/harbour-ci/clean-work.sh
#
# Which _work: the runner that started this hook, found from its parent process (whose binary is
# <runner>/bin/Runner.Worker), never from job-supplied input. A hook gets no arguments;
# a person may pass a runner directory to clean one by hand. Either way it refuses (non-zero, no
# change) unless the directory is a configured runner (has .runner) and its _work, resolved, is a
# directory named _work directly inside it. A non-zero exit fails the job at start, so a job never
# runs in a half-clean workspace.
set -euo pipefail

IMAGE='busybox:1.37.0'

refuse() { echo "clean-work: $*; nothing changed" >&2; exit 1; }

# The runner directory of the Runner.Worker that started this hook, or nothing. The runner runs a
# hook as its own direct child (`bash -e <hook>`), so only the parent is checked: a script some
# job step starts further down the tree is never mistaken for the hook.
runner_from_parent() {
  local exe
  exe=$(readlink "/proc/$PPID/exe" 2>/dev/null || true)
  if [ "${exe##*/}" = Runner.Worker ]; then dirname "$(dirname "$exe")"; fi
}

if [ "$#" -gt 1 ]; then refuse "takes at most one argument, a runner directory"; fi
if [ "$#" -eq 1 ]; then runner=$1; else runner=$(runner_from_parent); fi

[ -n "$runner" ] || refuse "no runner directory (not started by an Actions runner, and none given)"
case "$runner" in /*) ;; *) refuse "runner directory '$runner' is not an absolute path" ;; esac
[ -d "$runner" ] || refuse "runner directory '$runner' is not a directory"
runner=$(cd "$runner" && pwd -P)
[ "$runner" != / ] || refuse "runner directory resolves to /"
[ -f "$runner/.runner" ] || refuse "'$runner' is not a configured Actions runner (no .runner file)"

if [ ! -e "$runner/_work" ]; then echo "clean-work: $runner/_work does not exist yet; nothing to do"; exit 0; fi
[ -d "$runner/_work" ] || refuse "'$runner/_work' is not a directory"
work=$(cd "$runner/_work" && pwd -P)
[ "${work##*/}" = _work ] && [ "$(dirname "$work")" = "$runner" ] || refuse "'$runner/_work' resolves to '$work', not a _work directory inside the runner"

uid=$(id -u)
gid=$(id -g)
# Anything under _work this user does not own. A root-owned directory it cannot enter is itself
# listed, so -quit on the first is enough to decide.
foreign() { find "$work" -xdev ! -user "$uid" -print -quit 2>/dev/null || true; }

if [ -z "$(foreign)" ]; then echo "clean-work: everything under $work is owned by $(id -un); nothing to do"; exit 0; fi

echo "clean-work: handing files under $work back to $(id -un) ($uid:$gid)"
docker run --rm --network none --user 0:0 -v "$work:/w" "$IMAGE" \
  sh -c "find /w -xdev ! -user $uid ! -type l -exec chmod u+rwX {} + && find /w -xdev ! -user $uid -exec chown -h $uid:$gid {} +"

left=$(foreign)
[ -z "$left" ] || { echo "clean-work: still not owned by $(id -un) after the fix: $left" >&2; exit 1; }
echo "clean-work: done"
