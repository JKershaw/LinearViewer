// SPDX-License-Identifier: AGPL-3.0-or-later
// A throwaway "workshop" repo for the export tests (LIN-4752): a git repo in a temp dir with a
// manifest and lock at the paths the export reads, so each test plants exactly the files it needs.
// No network, no real repo. Files are added by name with `git add -f`, so a test can track a file
// under an ignored directory (a tracked data/ folder) and leave another untracked beside it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCK_PATH, MANIFEST_PATH, RULES_DATA_PATH } from '../../../scripts/export/paths.mjs';
import { runExport } from '../../../scripts/export/pipeline.mjs';

// Planted literals for the rules engine. The nickname and the personal path are built at run time so
// this source never spells them (the repo's own release checks would read a literal here as a stray
// occurrence); the denylisted id and handle are made up.
export const PLANTED = Object.freeze({
  nickname: ['Kul', 'cho'].join(''),
  personalPath: ['', 'Users', 'plantedname', ''].join('/'),
  id: 'acct-planted-0001',
  handle: '@planted-handle',
});
export const FIXTURE_RULES_DATA = Object.freeze({
  nicknames: [PLANTED.nickname.toLowerCase()],
  denylist: [PLANTED.id, PLANTED.handle],
});

// The root files every release needs (scripts/export/stage-checks.mjs REQUIRED_ROOT_FILES). Each
// workshop starts with them; commitManifest classifies them in and commitLock lists them unless a
// test names them itself, so a test spells out only the files it is about.
export const BASICS = Object.freeze({
  'README.md': '# Workshop\n',
  'package.json': JSON.stringify({ name: 'workshop', version: '0.0.0', private: true }, null, 2) + '\n',
  LICENSE: 'A licence for the workshop fixture.\n',
  'CONTRIBUTING.md': '# Contributing\n',
});
export const BASIC_PATHS = Object.freeze(Object.keys(BASICS));
/** The paths plus the basics, sorted: what a run ships beside the files a test names. */
export const withBasics = paths => [...new Set([...BASIC_PATHS, ...paths])].sort();

// The headings and opening of the SIL Open Font License 1.1; enough of its own text to be that licence.
export const OFL = [
  'Copyright (c) 2026 The Fixture Font Project Authors',
  'This Font Software is licensed under the SIL Open Font License, Version 1.1.',
  'SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007',
  'PREAMBLE', 'The goals of the Open Font License (OFL) are to stimulate worldwide development of collaborative font projects.',
  'DEFINITIONS', '"Font Software" refers to the set of files released by the Copyright Holder(s) under this license.',
  'PERMISSION & CONDITIONS', 'Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software.',
  'TERMINATION', 'This license becomes null and void if any of the above conditions are not met.',
  'DISCLAIMER', 'THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.',
].join('\n') + '\n';

const GIT_IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const FIXED_DATE = '2026-01-01T00:00:00Z';

export function makeWorkshop() {
  const dir = mkdtempSync(join(tmpdir(), 'export-workshop-'));
  const stages = [];
  const git = (...args) => execFileSync('git', ['-C', dir, ...GIT_IDENTITY, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
  git('init', '-q', '-b', 'main');

  const write = files => {
    for (const [p, text] of Object.entries(files)) {
      if (text === null) { rmSync(join(dir, p), { force: true }); continue; }
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
  };

  const shop = {
    dir,
    git,
    /** Writes files on disk without tracking them (an `.env`, a local `data/` folder). */
    untracked(files) { write(files); },
    /** Writes and commits the named files (null deletes one); returns the new sha. */
    commit(files, message = 'c') {
      write(files);
      const paths = Object.keys(files);
      const gone = paths.filter(p => files[p] === null);
      const kept = paths.filter(p => files[p] !== null);
      if (kept.length) git('add', '-f', '--', ...kept);
      if (gone.length) git('rm', '-q', '--cached', '--ignore-unmatch', '--', ...gone);
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD').trim();
    },
    /** Commits a manifest (an object) at the path the export reads it from, with the basics in. */
    commitManifest(manifest, message = 'manifest') {
      const named = new Set([...(manifest.in ?? []), ...(manifest.out ?? [])].map(e => e.path));
      const basics = BASIC_PATHS.filter(p => !named.has(p)).map(path => ({ path, why: 'Every release needs it.' }));
      const full = { ...manifest, in: [...basics, ...(manifest.in ?? [])] };
      return shop.commit({ [MANIFEST_PATH]: JSON.stringify(full, null, 2) + '\n' }, message);
    },
    /** Commits a lock listing these paths plus the basics, in the format the export reads. */
    commitLock(paths, message = 'lock') {
      return shop.commit({ [LOCK_PATH]: withBasics(paths).map(p => p + '\n').join('') }, message);
    },
    /** Points origin/main at a commit, as a fetch would, without any remote. */
    publishOriginMain(sha = 'HEAD') {
      git('update-ref', 'refs/remotes/origin/main', git('rev-parse', sha).trim());
    },
    /** Rewrites the lock with --refresh-lock and commits it, so a test reaches the later steps. */
    lockAll() {
      const res = shop.run({ refreshLock: true });
      if (!res.ok) throw new Error('lockAll: ' + res.refusals.map(String).join('\n'));
      return shop.commit({ [LOCK_PATH]: shop.lockOnDisk() }, 'lock');
    },
    lockOnDisk() {
      const p = join(dir, LOCK_PATH);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    },
    /** Runs the export on this workshop; source defaults to HEAD so a test need not publish. */
    run(options = {}) {
      const result = runExport({ repo: dir, source: 'HEAD', ...options });
      if (result.stageDir) stages.push(result.stageDir);
      return result;
    },
    cleanup() {
      for (const s of stages) rmSync(s, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
  // Every workshop starts with the rules data file the engine reads (out under scripts/export/) and
  // the root files every release needs.
  shop.commit({ [RULES_DATA_PATH]: JSON.stringify(FIXTURE_RULES_DATA, null, 2) + '\n', ...BASICS }, 'rules data and basics');
  return shop;
}

// The release identity a fixture manifest carries (LIN-4753): a made-up name and a GitHub noreply
// address in the manifest's `release` shape.
export const RELEASE_IDENTITY = Object.freeze({ name: 'Harbour Release', email: '1234567+harbour-release@users.noreply.github.com' });

// The tests gate's fixtures (LIN-4753). FIXTURE_WORKFLOW has the real test.yml's shape (three test
// jobs, each step's env as CI sets it, the e2e shard expression) with commands a fixture
// package.json maps to tiny scripts, so the real gate can run end to end in a second.
export const FIXTURE_WORKFLOW = `name: Tests
on:
  pull_request:
    branches: [main]
jobs:
  unit:
    runs-on: \${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}
    steps:
      - uses: actions/checkout@v4
      - name: Install dependencies
        run: npm ci
      - name: Run unit tests
        run: npm run test:hermetic:keyed
        env:
          CI: true
          MONGODB_TEST_URI: mongodb://localhost:\${{ job.services.mongodb.ports['27017'] }}
  unit-proxy:
    runs-on: \${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}
    steps:
      - uses: actions/checkout@v4
      - name: Run unit tests (proxy, clock +400d)
        run: npm run test:hermetic:proxy
        env:
          CI: true
          MONGODB_TEST_URI: mongodb://localhost:\${{ job.services.mongodb.ports['27017'] }}
          CLOCK_SHIFT_DAYS: 400
  e2e:
    runs-on: \${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}
    strategy:
      matrix:
        shard: [1, 2]
    steps:
      - uses: actions/checkout@v4
      - name: Run E2E tests
        run: npm run test:e2e -- --shard=\${{ matrix.shard }}/\${{ strategy.job-total }}
        env:
          SESSION_SECRET: test-secret-for-ci
`;
export const FIXTURE_TEST_SCRIPTS = Object.freeze({
  'test:hermetic:keyed': 'node -e 0',
  'test:hermetic:proxy': 'node -e 0',
  'test:e2e': 'node -e 0',
});
/** A fixture package.json with this version and the test scripts the fixture workflow runs. */
export const fixturePackage = (version, scripts = FIXTURE_TEST_SCRIPTS) =>
  JSON.stringify({ name: 'workshop', version, private: true, scripts }, null, 2) + '\n';
/** A package-lock.json with no dependencies, so `npm ci` in the stage runs offline in a moment. */
export const fixtureLock = version => JSON.stringify({
  name: 'workshop', version, lockfileVersion: 3, requires: true, packages: { '': { name: 'workshop', version } },
}, null, 2) + '\n';
/** The caller env the gate needs: PATH, a loopback Mongo URI and a browsers path that exists. */
export const gateEnv = (extra = {}) => ({
  PATH: process.env.PATH, EXPORT_MONGODB_TEST_URI: 'mongodb://127.0.0.1:27017', PLAYWRIGHT_BROWSERS_PATH: tmpdir(), ...extra,
});
/** runExport `testsGate` options that pass without running anything: for tests about other steps. */
export const passingTestsGate = (overrides = {}) => ({ env: gateEnv(), run: () => ({ status: 0 }), portsInUse: () => [], ...overrides });

/**
 * A local bare repository standing in for the public repo (LIN-4753). `refs()` lists its refs as
 * `{ 'refs/heads/main': sha, … }`; `show(rev)` prints an object raw; `cleanup()` removes it.
 */
export function makeBareTarget() {
  const dir = mkdtempSync(join(tmpdir(), 'export-target-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q', '--bare', '-b', 'main');
  return {
    dir,
    git,
    refs() {
      const out = git('for-each-ref', '--format=%(refname) %(objectname)');
      return Object.fromEntries(out.split('\n').filter(Boolean).map(l => l.split(' ')));
    },
    show(rev, type) { return git('cat-file', type ?? '-p', rev); },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

/** git ls-files in a stage: what scanDirectory and the code censuses would see. */
export function stagedByGit(stageDir) {
  return execFileSync('git', ['-C', stageDir, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean).sort();
}

/** The refusals as `rule path` strings, sorted, for compact assertions. */
export function refusalKeys(result) {
  return result.refusals.map(r => `${r.rule} ${r.path}`).sort();
}
