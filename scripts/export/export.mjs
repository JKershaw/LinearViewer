#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// The export CLI (LIN-4752). Stages a named commit (default origin/main) into a fresh git work tree
// from scripts/export/manifest.json and scripts/export/in.lock, or refuses with every reason found.
//
//   node scripts/export/export.mjs [--source <ref>] [--stage <empty dir>]
//   node scripts/export/export.mjs --refresh-lock [--source <ref>]   # rewrites in.lock; commit the diff
//
// Exit 0 with the stage path on success, 1 with one `refused [rule] path: why` line per refusal, 2 for a bad argument (a flag with no value, or an unknown flag).
import { execFileSync } from 'node:child_process';
import { runExport } from './pipeline.mjs';
import { DEFAULT_SOURCE } from './paths.mjs';

function parseArgs(argv) {
  const opts = { source: DEFAULT_SOURCE, refreshLock: false, stageDir: undefined };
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
    else throw new Error(`unknown argument: ${arg}`);
  }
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
