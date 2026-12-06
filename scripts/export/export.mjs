#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// The export CLI (LIN-4752). Stages a named commit (default origin/main) into a fresh git work tree
// from scripts/export/manifest.json and scripts/export/in.lock, or refuses with every reason found.
//
//   node scripts/export/export.mjs [--source <ref>] [--stage <empty dir>]
//   node scripts/export/export.mjs --refresh-lock [--source <ref>]   # rewrites in.lock; commit the diff
//   node scripts/export/export.mjs --target <repo> [--push] [--source <ref>] [--stage <empty dir>]
//
// With --target (LIN-4753) the staged and checked tree becomes a release of the target repository:
// a dry run by default, which only reads the target and reports what would be committed, tagged
// and pushed; with --push, one new commit on the target's main tagged v<version>, pushed atomically.
//
// Exit 0 with the stage path (or the release report) on success, 1 with one `refused [rule] path: why` line per refusal, 2 for a bad argument (a flag with no value, an unknown flag, --push without --target, --refresh-lock with --target).
import { execFileSync } from 'node:child_process';
import { runExport } from './pipeline.mjs';
import { DEFAULT_SOURCE } from './paths.mjs';

function parseArgs(argv) {
  const opts = { source: DEFAULT_SOURCE, refreshLock: false, stageDir: undefined, target: undefined, push: false };
  const valueOf = (flag, i) => {
    const v = argv[i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--refresh-lock') opts.refreshLock = true;
    else if (arg === '--source') opts.source = valueOf(arg, ++i);
    else if (arg === '--stage') opts.stageDir = valueOf(arg, ++i);
    else if (arg === '--target') opts.target = valueOf(arg, ++i);
    else if (arg === '--push') opts.push = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (opts.push && !opts.target) throw new Error('--push needs --target <repo>: say where the release goes');
  if (opts.refreshLock && opts.target) throw new Error('--refresh-lock writes the lock and releases nothing; run it without --target');
  return opts;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const result = runExport({ repo, ...opts });
for (const r of result.refusals) console.error(String(r));
if (!result.ok) {
  if (result.stageDir) console.error(`the stage is left at ${result.stageDir} for inspection`);
  console.error(`export refused: ${result.refusals.length} refusal(s)`);
  process.exit(1);
}
if (result.lockWritten) console.log(`wrote ${result.lockWritten}; read and commit the diff`);
else console.log(`staged ${result.shipped.length} files from ${result.commit} at ${result.stageDir}`);
// On stderr: stdout's one line ends with the stage path, which callers read.
if (result.tagged.length) {
  console.error(`added the SPDX licence line to ${result.tagged.length} staged file(s) the source lacks it on; run node scripts/codemods/add-spdx-header.mjs to tag them at source`);
}
const r = result.release;
if (r) {
  const onto = r.parent ? `onto ${r.parent}` : 'as its first commit';
  if (r.pushed) {
    console.log(`released ${r.tag}: commit ${r.commit} on ${r.target} main (${onto}), tag ${r.tag}, as ${r.author}`);
  } else {
    console.log([
      `dry run, nothing committed, tagged or pushed. With --push it would:`,
      `  commit tree ${r.tree} (${r.files} files) on ${r.target} main ${onto}`,
      `  as ${r.author}, message "${r.message}"`,
      `  tag ${r.tag} (annotated, "${r.message}")`,
      `  push main and ${r.tag} atomically`,
    ].join('\n'));
  }
}
