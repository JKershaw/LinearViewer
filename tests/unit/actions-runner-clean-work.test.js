// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The self-hosted Actions runners' clean-start hook (LIN-4744): scripts/actions-runner/clean-work.sh.
 *
 * The hook runs as root (through a throwaway container) on John's laptop, before every CI job, so
 * what it may touch is the part tested here: it acts only on a configured runner's own `_work`, and
 * it refuses (non-zero, docker never run, nothing changed) for an empty, relative, `/`, missing or
 * unconfigured runner directory, and for a `_work` that resolves anywhere else. A job never passes
 * it arguments, and with none it looks only at its parent process, so a test (or a job step) that
 * starts it is never mistaken for the runner.
 *
 * `docker` and `id` are stand-ins on PATH: a unit test cannot make root-owned files. The real
 * property, a host job's checkout after the E2E container on the same runner, was witnessed in the
 * Linux VM (the PR for LIN-4744 records it): without the hook `git clean -ffdx` fails with EACCES,
 * with it the clean succeeds.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/actions-runner-clean-work.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const HOOK_PATH = 'scripts/actions-runner/clean-work.sh';
const HOOK = join(repoRoot, HOOK_PATH);
const RUNBOOK = 'docs/runbooks/actions-runner.md';

let scratch;
let fakeBin;
let dockerLog;

// A configured runner directory (it has .runner) with a _work holding a file, as the runner lays it out.
function makeRunner(name, { work = true } = {}) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.runner'), '{"agentName":"test","workFolder":"_work"}\n');
  if (work) {
    mkdirSync(join(dir, '_work', '_actions'), { recursive: true });
    writeFileSync(join(dir, '_work', '_actions', 'action.yml'), 'kept\n');
  }
  return realpathSync(dir);
}

function runHook(args, { uid } = {}) {
  writeFileSync(dockerLog, '');
  const env = { PATH: `${fakeBin}:${process.env.PATH}`, FAKE_DOCKER_LOG: dockerLog, HOME: scratch };
  if (uid !== undefined) env.FAKE_UID = String(uid);
  const res = spawnSync('bash', [HOOK, ...args], { encoding: 'utf8', env });
  return { status: res.status, out: `${res.stdout}${res.stderr}`, docker: readFileSync(dockerLog, 'utf8') };
}

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'clean-work-'));
  fakeBin = join(scratch, 'bin');
  dockerLog = join(scratch, 'docker.log');
  mkdirSync(fakeBin);
  // docker: records its arguments and changes nothing.
  writeFileSync(join(fakeBin, 'docker'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$FAKE_DOCKER_LOG"\n');
  // id: the real one, except `id -u` answers FAKE_UID when set, so the hook sees files it does not own.
  writeFileSync(join(fakeBin, 'id'), '#!/usr/bin/env bash\nif [ "$1" = -u ] && [ -n "${FAKE_UID:-}" ]; then echo "$FAKE_UID"; else exec /usr/bin/id "$@"; fi\n');
  chmodSync(join(fakeBin, 'docker'), 0o755);
  chmodSync(join(fakeBin, 'id'), 0o755);
});

after(() => rmSync(scratch, { recursive: true, force: true }));

describe('clean-work.sh: where it may act', () => {
  test('the hook is executable, in the tree and in git (mode 100755)', () => {
    assert.ok(statSync(HOOK).mode & 0o111, 'executable on disk');
    const staged = execFileSync('git', ['ls-files', '-s', '--', HOOK_PATH], { cwd: repoRoot, encoding: 'utf8' });
    assert.match(staged, /^100755 /, 'tracked as executable, so a clone installs it runnable');
  });

  const refusals = [
    ['an empty runner directory', () => [''], /no runner directory/],
    ['a relative path', () => ['actions-runner-1'], /not an absolute path/],
    ['/', () => ['/'], /not a configured Actions runner|resolves to \//],
    ['a directory that does not exist', () => [join(scratch, 'nowhere')], /not a directory/],
    ['a directory that is not a configured runner (no .runner)', () => { const d = join(scratch, 'plain'); mkdirSync(join(d, '_work'), { recursive: true }); return [d]; }, /not a configured Actions runner/],
    ['two arguments', () => [makeRunner('two-a'), makeRunner('two-b')], /at most one argument/],
  ];
  for (const [what, args, want] of refusals) {
    test(`refuses ${what}: non-zero, docker never run`, () => {
      const res = runHook(args());
      assert.notEqual(res.status, 0, res.out);
      assert.match(res.out, want);
      assert.match(res.out, /nothing changed/);
      assert.equal(res.docker, '', 'docker was not run');
    });
  }

  test('refuses a _work that resolves outside the runner, even when the target is named _work', () => {
    const runner = makeRunner('linked', { work: false });
    const elsewhere = join(scratch, 'elsewhere', '_work');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'precious'), 'x\n');
    symlinkSync(elsewhere, join(runner, '_work'));
    const res = runHook([runner], { uid: 0 });
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /not a _work directory inside the runner/);
    assert.equal(res.docker, '');
    assert.ok(existsSync(join(elsewhere, 'precious')));
  });

  test('refuses a _work that is a file', () => {
    const runner = makeRunner('filework', { work: false });
    writeFileSync(join(runner, '_work'), 'not a dir\n');
    const res = runHook([runner]);
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /is not a directory/);
  });

  test('with no argument, outside a runner, it refuses: its parent is not Runner.Worker', () => {
    const res = runHook([]);
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /no runner directory \(not started by an Actions runner/);
    assert.equal(res.docker, '');
  });
});

describe('clean-work.sh: what it does on a runner', () => {
  test('a new runner with no _work yet: nothing to do, exit 0', () => {
    const res = runHook([makeRunner('fresh', { work: false })]);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /does not exist yet; nothing to do/);
    assert.equal(res.docker, '');
  });

  test('everything under _work already owned by the runner user: exit 0, docker not run, nothing removed', () => {
    const runner = makeRunner('clean');
    const res = runHook([runner]);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /nothing to do/);
    assert.equal(res.docker, '');
    assert.ok(existsSync(join(runner, '_work', '_actions', 'action.yml')), '_actions is kept');
  });

  test('foreign files: one throwaway container, no network, the resolved _work only, ownership handed to the runner user', { skip: process.getuid?.() === 0 ? 'running as root: every file is owned by uid 0' : false }, () => {
    const runner = makeRunner('foreign');
    const gid = execFileSync('/usr/bin/id', ['-g'], { encoding: 'utf8' }).trim();
    // FAKE_UID=0: to the hook, every file here belongs to someone else, as the container's root-owned files do.
    const res = runHook([runner], { uid: 0 });
    const calls = res.docker.trim().split('\n');
    assert.equal(calls.length, 1, `one docker run: ${res.docker}`);
    const [call] = calls;
    assert.match(call, /^run --rm --network none --user 0:0 /);
    assert.ok(call.includes(` -v ${join(runner, '_work')}:/w busybox:1.37.0 `), call);
    assert.match(call, /find \/w -xdev ! -user 0 -exec chown -h 0:/);
    assert.ok(call.includes(`chown -h 0:${gid} {} +`), call);
    assert.doesNotMatch(call.split(' sh -c ')[1], /\brm\b|-delete/, 'what the container runs deletes nothing');
    // The stand-in docker changed nothing, so the files are still "foreign": the hook must fail the job, not run on.
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /still not owned by .* after the fix/);
    assert.ok(existsSync(join(runner, '_work', '_actions', 'action.yml')));
  });
});

describe('the runbook installs it', () => {
  const runbook = readFileSync(join(repoRoot, RUNBOOK), 'utf8');
  test('names the hook, where it is installed and the .env line that sets it', () => {
    assert.ok(runbook.includes(HOOK_PATH), `${RUNBOOK} names ${HOOK_PATH}`);
    assert.ok(runbook.includes('ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/harbour-ci/clean-work.sh'), 'the .env line');
  });
  test('opens with the rule: never register a runner while the repo is public', () => {
    const top = runbook.split('\n').slice(0, 15).join('\n');
    assert.match(top, /[Nn]ever register .* while the repo(sitory)? is public/);
  });
});
