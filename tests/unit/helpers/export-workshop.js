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
    /** Commits a manifest (an object) at the path the export reads it from. */
    commitManifest(manifest, message = 'manifest') {
      return shop.commit({ [MANIFEST_PATH]: JSON.stringify(manifest, null, 2) + '\n' }, message);
    },
    /** Commits a lock listing exactly these paths, in the format the export writes. */
    commitLock(paths, message = 'lock') {
      return shop.commit({ [LOCK_PATH]: paths.map(p => p + '\n').join('') }, message);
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
  // Every workshop starts with the rules data file the engine reads (out under scripts/export/).
  shop.commit({ [RULES_DATA_PATH]: JSON.stringify(FIXTURE_RULES_DATA, null, 2) + '\n' }, 'rules data');
  return shop;
}

/** git ls-files in a stage: what scanDirectory and the code censuses would see. */
export function stagedByGit(stageDir) {
  return execFileSync('git', ['-C', stageDir, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean).sort();
}

/** The refusals as `rule path` strings, sorted, for compact assertions. */
export function refusalKeys(result) {
  return result.refusals.map(r => `${r.rule} ${r.path}`).sort();
}
