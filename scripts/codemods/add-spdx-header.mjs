#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * scripts/codemods/add-spdx-header.mjs  (LIN-1651)
 *
 * Gives every first-party source file Harbour's licence tag, one SPDX line:
 *
 *   // SPDX-License-Identifier: AGPL-3.0-or-later     (.js .mjs .cjs)
 *   /* SPDX-License-Identifier: AGPL-3.0-or-later *\/  (.css)
 *   # SPDX-License-Identifier: AGPL-3.0-or-later      (.sh)
 *
 * The line goes first, or second under a `#!` shebang (a shebang must stay
 * first). The tag is the whole header: the copyright holder lives in the
 * README notice, and the words `Copyright`, `@license` and `Released under`
 * stay out of it because `tests/unit/vendor-assets.test.js` reads them in the
 * head of a `public/*.js` as a vendored third-party banner.
 *
 * Idempotent: a file whose first line (or second, after a shebang) already
 * holds the tag is skipped, so re-running after a rebase only touches files
 * added since. That is how header conflicts are settled: re-run, never
 * hand-merge.
 *
 * This module is also the one definition of which files are covered and how
 * the tag is spelled. Two readers hold the line (decision-331202b0 on LIN-1651,
 * which stopped the guard failing main for files other work lands untagged):
 *
 *   - the export (`scripts/export/stage.mjs` buildStage) tags every covered
 *     file it stages with `isCoveredPath` and `addSpdxHeader`, so the public
 *     tree carries the tag whether or not the source commit does;
 *   - `tests/unit/licence.test.js` lists covered files without the tag in the
 *     working tree as a warning naming this codemod, without failing.
 *
 * A test that reads a source file's bytes or lines and
 * must not count the tag takes it from `HEADER_BY_EXT` here
 * (`tests/unit/prompt-size-budget.test.js`,
 * `scripts/code-shape/shape-core.test.mjs`), never a copy of the string.
 *
 * Usage:
 *   node scripts/codemods/add-spdx-header.mjs [--dry-run]
 */

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SPDX_ID = 'AGPL-3.0-or-later';
const TAG = `SPDX-License-Identifier: ${SPDX_ID}`;

export const HEADER_BY_EXT = {
  '.js': `// ${TAG}`,
  '.mjs': `// ${TAG}`,
  '.cjs': `// ${TAG}`,
  '.css': `/* ${TAG} */`,
  '.sh': `# ${TAG}`,
};

// Repo-relative prefixes the header does not cover, each with its reason.
// A path is excluded when it equals a prefix or sits under it.
export const EXCLUDED_PREFIXES = [
  ['.git', 'version control internals, not source'],
  ['docs', 'documentation, papers and archived reviews: held back from the public export by default (LIN-1687, LIN-4609)'],
  ['experiments', 'one-off research code on LIN-1687\'s Out list, not shipped'],
  ['scripts/eval/fixtures', 'gitignored bulk fetch output and curated eval data on LIN-1687\'s Out list'],
  ['data', 'gitignored local database files'],
  ['test-results', 'gitignored Playwright output'],
  ['playwright-report', 'Playwright HTML report output'],
];

// Directory names skipped wherever they appear: installed third-party code.
const EXCLUDED_DIR_NAMES = new Set(['node_modules']);

// Every directory whose name starts with '.' is skipped too: .git, .github
// (yml only), and local tool state such as .claude/worktrees (another
// checkout's files, never this tree's source), .playwright and .local.
const isDotDir = (name) => name.startsWith('.');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function isExcluded(rel) {
  return EXCLUDED_PREFIXES.some(([p]) => rel === p || rel.startsWith(p + '/'));
}

/**
 * True when a repo-relative file path (with `/` separators) must carry the tag:
 * its extension has a header form, it is outside EXCLUDED_PREFIXES, and no
 * directory on its way is `node_modules` or a dot-directory. The same rule the
 * walk in `coveredFiles` applies, for a caller that already has the paths (the
 * export reads them from git, not from a directory walk).
 */
export function isCoveredPath(rel) {
  if (!HEADER_BY_EXT[extname(rel)] || isExcluded(rel)) return false;
  const dirs = rel.split('/').slice(0, -1);
  return !dirs.some((d) => EXCLUDED_DIR_NAMES.has(d) || isDotDir(d));
}

/** Every covered file, repo-relative with `/` separators, sorted. */
export function coveredFiles(root = ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (isExcluded(rel)) continue;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIR_NAMES.has(entry.name) && !isDotDir(entry.name)) walk(abs);
      } else if (entry.isFile() && isCoveredPath(rel)) {
        out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/** True when the tag is on line 1, or on line 2 under a shebang. */
export function hasSpdxHeader(source) {
  const lines = source.split('\n', 3);
  const line = lines[0].startsWith('#!') ? lines[1] : lines[0];
  return typeof line === 'string' && line.includes(TAG);
}

/** The source with the header added; unchanged when it already has one. */
export function addSpdxHeader(source, ext) {
  if (hasSpdxHeader(source)) return source;
  const header = HEADER_BY_EXT[ext];
  if (!header) throw new Error(`No SPDX header form for ${ext}`);
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    if (nl === -1) return `${source}\n${header}\n`;
    return `${source.slice(0, nl + 1)}${header}\n${source.slice(nl + 1)}`;
  }
  return `${header}\n${source}`;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const files = coveredFiles();
  let changed = 0;
  for (const rel of files) {
    const abs = join(ROOT, rel);
    const before = readFileSync(abs, 'utf8');
    const after = addSpdxHeader(before, extname(rel));
    if (after === before) continue;
    changed++;
    if (!dryRun) writeFileSync(abs, after);
  }
  console.log(`${dryRun ? 'would change' : 'changed'} ${changed}/${files.length} files`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
