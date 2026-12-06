# Actions runner (self-hosted)

Runs every GitHub Actions CI job for `JKershaw/LinearViewer` on John's Mac instead of GitHub's machines (LIN-4744). "Actions runner" here means a GitHub Actions self-hosted runner. It is not the dispatch runner in `runner-hosted-witness.md`.

**Never register an Actions runner while the repo is public.** A `pull_request` run takes its workflow YAML from the PR, so anyone opening a PR can write `runs-on: harbour-ci`, whatever the repo variable says, and run their code on the laptop. Register only after LinearViewer is private (LIN-4606), and keep fork pull request workflows off (Settings → Actions → General).

## How it fits together

- **Linux runners in a VM, not macOS runners.** The unit jobs use a `mongo:8.0.32` service container and the E2E shards run in the Playwright container. GitHub supports `services:` and `container:` only on Linux runners. So the runners run in an arm64 Linux VM (Colima) on the Mac, with Docker inside it. The jobs are identical on both kinds of machine.
- **Four runners, all labelled `harbour-ci`, in one VM.** A runner takes one job at a time, and a run is eight jobs (unit, unit-proxy, four E2E shards, secret scan, then `CI success`). With four, a run takes about as long as its slowest jobs, not their sum. The unit jobs' Mongo services publish random ports (`ports: - 27017`), so jobs sharing the VM never collide, and only the unit arm probes the e2e ports.
- **One repo variable picks the machine.** Every job says `runs-on: ${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}`. Unset means GitHub's machines; `harbour-ci` means these runners. `tests/unit/ci-workflow.test.js` fails on any job that names its own machine.
- **The VM is sealed off from the Mac.** It mounts no Mac folder, so a job cannot read John's files. It forwards no ports, so CI's Mongo and its 3001 to 3003 servers never show up on the Mac's `localhost`, where fleet agents run `npm test` on the same ports.
- **A clean-start hook on every runner.** The E2E container runs as root, so it leaves root-owned files (`node_modules/`, `test-results/`, the Node it installs in `_tool`, npm's cache in `_temp/_github_home`) in the runner's `_work`. A runner keeps `_work` between jobs, so the next job's checkout on that runner would fail with "Permission denied". `scripts/actions-runner/clean-work.sh` runs before every job and hands those files back to the runner user. It deletes nothing, and it acts only on its own runner's `_work`.

## 1. Install the VM (once)

On the Mac:

```bash
brew install colima docker
colima start harbour-ci --vm-type vz --arch aarch64 --cpus 6 --memory 12 --disk 100 \
  --runtime docker --port-forwarder none --mount none --activate=false
colima ssh -p harbour-ci -- uname -r   # must not be 6.19 to 7.0.13 (mongo 8 refuses those, SERVER-121912)
```

`--activate=false` leaves your current Docker context (for example Docker Desktop) alone. Six CPUs leave four for the fleet. If runs are much slower than the baseline in `docs/architecture/ci.md`, change `--cpus` and `--memory` with `colima stop harbour-ci` and then `colima start harbour-ci --cpus 8 --memory 16`.

Start the VM at login with a LaunchAgent:

```bash
cat > ~/Library/LaunchAgents/cat.harbour.colima-harbour-ci.plist <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>cat.harbour.colima-harbour-ci</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/colima</string><string>start</string><string>harbour-ci</string>
    <string>--foreground</string><string>--activate=false</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
EOF
launchctl load ~/Library/LaunchAgents/cat.harbour.colima-harbour-ci.plist
```

## 2. Install the clean-start hook (once, and again whenever the script changes)

From a clone of the repo on the Mac. The hook lives outside every runner directory and its `_work`, owned by root, so a job cannot edit it:

```bash
colima ssh -p harbour-ci -- sudo install -d -m 755 /opt/harbour-ci
colima ssh -p harbour-ci -- sudo tee /opt/harbour-ci/clean-work.sh < scripts/actions-runner/clean-work.sh > /dev/null
colima ssh -p harbour-ci -- sudo chmod 755 /opt/harbour-ci/clean-work.sh
colima ssh -p harbour-ci -- docker pull busybox:1.37.0
```

## 3. Register four runners (once, only after the repo is private)

Run this on the Mac, signed in to `gh` as the repo owner. Each runner gets a one-hour registration token, the `harbour-ci` label, the hook in its `.env`, and a systemd service in the VM, so it starts with the VM:

```bash
V=$(gh release view -R actions/runner --json tagName -q .tagName | sed 's/^v//')
for n in 1 2 3 4; do
  TOKEN=$(gh api -X POST repos/JKershaw/LinearViewer/actions/runners/registration-token -q .token)
  colima ssh -p harbour-ci -- bash -euc "
    mkdir -p ~/actions-runner-$n && cd ~/actions-runner-$n
    curl -fsSL -o runner.tgz https://github.com/actions/runner/releases/download/v$V/actions-runner-linux-arm64-$V.tar.gz
    tar xzf runner.tgz && rm runner.tgz
    sudo ./bin/installdependencies.sh > /dev/null
    ./config.sh --unattended --url https://github.com/JKershaw/LinearViewer --token $TOKEN \
      --name harbour-ci-$n --labels harbour-ci --work _work --replace
    echo 'ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/harbour-ci/clean-work.sh' >> .env
    sudo ./svc.sh install && sudo ./svc.sh start"
done
```

Keep `--work _work`, because the hook acts only on a directory called `_work` directly inside the runner.

## 4. Check they are online

```bash
gh api repos/JKershaw/LinearViewer/actions/runners -q '.runners[] | [.name, .status, .busy, ([.labels[].name] | join(","))] | @tsv'
```

You should see four rows `harbour-ci-N  online  false  self-hosted,Linux,ARM64,harbour-ci`. If a runner is offline, the VM is probably stopped. Run `colima status harbour-ci`, or `colima ssh -p harbour-ci -- sudo systemctl status 'actions.runner.*'`.

## 5. The flip, and the undo

Only after steps 1 to 4, with the repo private:

```bash
gh variable set CI_RUNS_ON --body harbour-ci -R JKershaw/LinearViewer
```

Then open (or re-run) a PR and check `gh pr checks <n>` reports `CI success`. Check where each job ran (`runner_group_name` is `Default` for these runners, and `GitHub Actions` for GitHub's machines):

```bash
gh api repos/JKershaw/LinearViewer/actions/runs/RUN_ID/jobs -q '.jobs[] | [.name, .conclusion, .runner_name, .runner_group_name] | @tsv'
```

In the same output, check that one runner took an E2E shard and later a host job (unit, secret scan or `CI success`), and that both passed. That proves the hook works on the real thing. To see the hook itself, look in the job's log, under "Set up runner", for the `clean-work:` lines.

**Undo:** `gh variable delete CI_RUNS_ON -R JKershaw/LinearViewer`. New runs go back to GitHub's machines. Runs already queued for `harbour-ci` stay queued: cancel them and re-run. If the runners are offline when a PR opens, its jobs wait (up to 24 hours) and `CI success` never reports, so undo or start the VM.

**Billing check, a week after the flip:** the jobs check above should show no `GitHub Actions` group. The billed minutes need the `user` scope: `gh auth refresh -h github.com -s user`, then `gh api users/JKershaw/settings/billing/usage`, or open github.com → Settings → Billing → Usage. Actions minutes should be near zero.

**Run time:** compare the first three runs' wall time with the baseline in `docs/architecture/ci.md`. If they are much slower, give the VM more CPUs (step 1) or add a runner (step 3 with `for n in 5`).

## 6. Keep it running and updated

- **Runners** update themselves when GitHub releases a new version (they need to be online to do so). Check the version with `colima ssh -p harbour-ci -- cat ~/actions-runner-1/.runner`, or see the runner list in Settings → Actions → Runners.
- **The VM's packages:** about monthly, run `colima ssh -p harbour-ci -- bash -c 'sudo apt-get update && sudo apt-get -y upgrade'`, then `colima restart harbour-ci`. Check `uname -r` again afterwards (step 1).
- **Colima itself:** `brew upgrade colima`, then `colima restart harbour-ci`.
- **Disk:** images and caches build up. Run `colima ssh -p harbour-ci -- docker system prune -af --filter 'until=168h'` monthly. It keeps anything used in the last week.
- **The hook:** when `scripts/actions-runner/clean-work.sh` changes on main, repeat step 2. No runner restart is needed.
- **Fleet headroom:** Spotlight indexing the dispatcher's workspace folders was measured at about 1.5 cores during the LIN-4744 research (not verified as the cause of the load). Add the `simple-dispatcher-workspaces` folder under System Settings → Spotlight → Search Privacy, or create a `.metadata_never_index` file in it.

## 7. Stop or remove

- **Pause** (the jobs wait): `colima stop harbour-ci`. **Resume:** `colima start harbour-ci --activate=false`. While paused, delete `CI_RUNS_ON` if PRs should not wait.
- **Remove a runner:**

```bash
n=1
TOKEN=$(gh api -X POST repos/JKershaw/LinearViewer/actions/runners/remove-token -q .token)
colima ssh -p harbour-ci -- bash -euc "cd ~/actions-runner-$n && sudo ./svc.sh stop && sudo ./svc.sh uninstall && ./config.sh remove --token $TOKEN && cd && sudo rm -rf ~/actions-runner-$n"
```

- **Remove everything:** delete the variable first, remove the four runners, then run `launchctl unload ~/Library/LaunchAgents/cat.harbour.colima-harbour-ci.plist`, `rm` that plist, and `colima delete harbour-ci`.
