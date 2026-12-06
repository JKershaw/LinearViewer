// SPDX-License-Identifier: AGPL-3.0-or-later
// Source-is-a-commit staging (LIN-4752, plan-62ae5ffb items 1-2). Everything the export reads comes
// from git objects at the named commit, never from the working tree, so an untracked `.env` or a
// local `data/` folder cannot ship whatever the manifest says. The stage is a fresh directory turned
// into a git work tree, and every staged file is `git add -f`ed before anything else runs on it:
// scanDirectory and the code censuses read `git ls-files`, and a file they cannot see is a file they
// do not check (docs/areas/platform-and-plumbing.md). `-f` because the staged `.gitignore` may name a
// folder whose files are tracked (a tracked `data/` must still be seen by every later check).
//
// The one change the stage makes to a blob is Harbour's licence tag (LIN-1651, decision-331202b0):
// a covered source file that reaches the stage without its SPDX line gets it, by the same rule and
// spelling as scripts/codemods/add-spdx-header.mjs. Work lands on main faster than files can be
// tagged by hand, so the source may lag; the public tree does not. Every later check, the release
// tree and the tests gate read the tagged bytes.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { addSpdxHeader, hasSpdxHeader, isCoveredPath } from '../codemods/add-spdx-header.mjs';

const MAX_BUFFER = 1024 * 1024 * 1024;
export const PLAIN_FILE = '100644';
export const EXECUTABLE_FILE = '100755';

function git(cwd, args, { input, encoding = 'utf8' } = {}) {
  const res = spawnSync('git', ['-C', cwd, '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args], {
    input, encoding, maxBuffer: MAX_BUFFER,
  });
  if (res.error) throw res.error;
  return res;
}

function gitOk(cwd, args, options) {
  const res = git(cwd, args, options);
  if (res.status !== 0) {
    const err = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : res.stderr;
    throw new Error(`git ${args[0]} failed: ${String(err).trim()}`);
  }
  return res.stdout;
}

/** The full sha a source names, or null when it does not name a commit. */
export function resolveCommit(repo, source) {
  if (typeof source !== 'string' || source === '' || source.startsWith('-')) return null;
  const res = git(repo, ['rev-parse', '--verify', '--quiet', `${source}^{commit}`]);
  return res.status === 0 ? res.stdout.trim() : null;
}

/** Every path git tracks at a commit: `[{ path, mode, type, oid }]`, in git's order. */
export function listTrackedAt(repo, commit) {
  const out = gitOk(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  return out.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, type, oid };
  });
}

/** Blob contents by oid, read in one `git cat-file --batch`: Map<oid, Buffer>. */
export function readBlobs(repo, oids) {
  const unique = [...new Set(oids)];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const out = gitOk(repo, ['cat-file', '--batch'], { input: Buffer.from(unique.join('\n') + '\n'), encoding: 'buffer' });
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    const header = out.subarray(at, eol).toString('utf8');
    const [oid, type, size] = header.split(' ');
    if (type !== 'blob') throw new Error(`git cat-file: ${header}`);
    const start = eol + 1;
    const end = start + Number(size);
    blobs.set(oid, out.subarray(start, end));
    at = end + 1; // the newline after each object
  }
  return blobs;
}

/** True when a directory does not exist or holds nothing. */
export function isFreshDir(dir) {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

/** A new empty stage directory under the OS temp dir. */
export const makeStageDir = () => mkdtempSync(join(tmpdir(), 'harbour-export-'));

/**
 * A blob as it ships: a covered source file without the SPDX line gets it (line 1, or line 2 under
 * a shebang); anything else is returned as the same Buffer. Returns `{ bytes, tagged }`.
 */
export function withLicenceTag(path, bytes) {
  if (!isCoveredPath(path)) return { bytes, tagged: false };
  const source = bytes.toString('utf8');
  if (hasSpdxHeader(source)) return { bytes, tagged: false };
  return { bytes: Buffer.from(addSpdxHeader(source, extname(path)), 'utf8'), tagged: true };
}

/**
 * Writes the selected entries' blobs into a fresh directory, makes it a git work tree and adds every
 * file. Entries must be plain or executable files (the caller refuses anything else first). Covered
 * source files missing the licence tag are written with it (withLicenceTag). Returns the paths it
 * tagged, sorted.
 */
export function buildStage(repo, entries, stageDir) {
  mkdirSync(stageDir, { recursive: true });
  const blobs = readBlobs(repo, entries.map(e => e.oid));
  const tagged = [];
  for (const e of entries) {
    const target = join(stageDir, e.path);
    mkdirSync(dirname(target), { recursive: true });
    const shipped = withLicenceTag(e.path, blobs.get(e.oid));
    if (shipped.tagged) tagged.push(e.path);
    writeFileSync(target, shipped.bytes);
    if (e.mode === EXECUTABLE_FILE) chmodSync(target, 0o755);
  }
  gitOk(stageDir, ['init', '-q']);
  gitOk(stageDir, ['add', '-A', '-f', '--', '.']);
  return tagged.sort();
}

/** What `git ls-files` lists in a work tree, sorted: what the censuses will see. */
export function stagedPaths(stageDir) {
  return gitOk(stageDir, ['ls-files', '-z']).split('\0').filter(Boolean).sort();
}
