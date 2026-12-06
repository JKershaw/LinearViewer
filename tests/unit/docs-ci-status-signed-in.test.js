// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Guard: no doc tells an agent to read this repo's GitHub API anonymously (LIN-4742).
 *
 * `docs/architecture/ci.md` used to tell agents to check CI with a bare
 * `curl https://api.github.com/repos/JKershaw/LinearViewer/actions/...`, on the grounds
 * that the repo was public. Once the repo is private (LIN-4606), GitHub answers those
 * calls with 404, so an agent following the doc reads "not found" instead of a CI result.
 * The doc now uses the signed-in `gh` CLI (`gh pr checks`, `gh run list`, `gh run view`).
 *
 * This test walks CLAUDE.md and every text file under docs/ at run time (no pinned
 * list), and fails on any command that names `api.github.com/repos/JKershaw/LinearViewer`
 * without a credential on the same command. A command is a line plus its `\`
 * continuation lines, so a multi-line curl is judged as one. `gh api repos/...` never
 * matches: it does not spell out api.github.com, and it signs in.
 *
 * Out of scope: the folders the public export leaves out (LIN-1687's Out list). They
 * are frozen records (review transcripts, paper evidence, survey notes) that may quote
 * the old instruction, and no agent reads them for how to work.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/docs-ci-status-signed-in.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// LIN-1687's Out list, as repo-relative path tests. The papers' evidence folders are
// each paper's `*-evidence/` folder; the charter transcript is one named folder.
const LEFT_OUT = [
  (path) => path.startsWith('docs/reviews/'),
  (path) => path.startsWith('docs/plans/survey/'),
  (path) => path.startsWith('docs/papers/harbour/how-the-charter-got-complicated-transcript/'),
  (path) => path.startsWith('docs/papers/') && /\/[^/]*-evidence\//.test(path),
];

// Binary files can hold no instruction.
const BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2']);

// The real scan must read at least this many files, or it has gone blind (a wrong
// root or an over-wide exclusion would otherwise pass by seeing nothing). The floor is
// set from the public tree, the smaller of the two trees this test runs in (LIN-4763):
// with the papers, the archive and the rest of the held set gone it scans 126 files on
// 6 Dec, against a little over 600 in the workshop. 100 leaves room for ordinary doc
// pruning and still fails a scan that reads only a few folders.
const MIN_FILES = 100;

const REPO_API = /api\.github\.com\/repos\/jkershaw\/linearviewer\b/i;
// A credential on the command: an Authorization header, or a token variable handed
// to curl. Either one means the call is signed in.
const CREDENTIAL = /authorization\s*:|\$\{?(?:GH_TOKEN|GITHUB_TOKEN)\b|-u\s+\S+:\S+/i;

/**
 * The commands in a text that call the repo's API without a credential.
 * @param {string} text
 * @returns {{ line: number, command: string }[]}
 */
function anonymousRepoApiCalls(text) {
  const lines = text.split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let command = lines[i];
    while (/\\\s*$/.test(lines[i]) && i + 1 < lines.length) {
      i++;
      command = `${command.replace(/\\\s*$/, ' ')}${lines[i]}`;
    }
    if (REPO_API.test(command) && !CREDENTIAL.test(command)) {
      found.push({ line: start + 1, command: command.trim() });
    }
  }
  return found;
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

function scannedFiles() {
  const files = ['CLAUDE.md'];
  for (const full of walk(join(repoRoot, 'docs'))) {
    const path = relative(repoRoot, full).split(sep).join('/');
    if (BINARY.has(extname(path).toLowerCase())) continue;
    if (LEFT_OUT.some((leftOut) => leftOut(path))) continue;
    files.push(path);
  }
  return files;
}

describe('anonymousRepoApiCalls', () => {
  test('flags a bare curl to the repo API, the old ci.md form', () => {
    const text = 'curl -s "https://api.github.com/repos/JKershaw/LinearViewer/actions/runs?per_page=5" | jq .';
    assert.deepEqual(anonymousRepoApiCalls(text).map((f) => f.line), [1]);
  });

  test('judges a multi-line curl as one command, reported at its first line', () => {
    const text = 'intro\nsleep 30 && curl -s \\\n  "https://api.github.com/repos/jkershaw/linearviewer/actions/runs" | \\\n  jq .';
    assert.deepEqual(anonymousRepoApiCalls(text).map((f) => f.line), [2]);
  });

  test('passes a call that carries a token', () => {
    const text = 'curl -H "Authorization: Bearer $GH_TOKEN" \\\n  https://api.github.com/repos/JKershaw/LinearViewer/actions/runs';
    assert.deepEqual(anonymousRepoApiCalls(text), []);
  });

  test('passes the signed-in gh commands and other repos', () => {
    const text = [
      'gh run list -R JKershaw/LinearViewer --limit 5',
      'gh api repos/JKershaw/LinearViewer/actions/runs',
      'curl -s https://api.github.com/repos/JKershaw/harbour/releases',
    ].join('\n');
    assert.deepEqual(anonymousRepoApiCalls(text), []);
  });
});

describe('CLAUDE.md and docs/ (outside the export\'s Out list)', () => {
  const files = scannedFiles();

  test('the scan reads the docs, not nothing', () => {
    assert.ok(files.includes('CLAUDE.md'));
    assert.ok(files.includes('docs/architecture/ci.md'));
    assert.ok(files.length >= MIN_FILES, `scanned only ${files.length} files`);
  });

  test('no doc tells an agent to call the repo\'s GitHub API without signing in', () => {
    const offences = [];
    for (const path of files) {
      for (const { line, command } of anonymousRepoApiCalls(readFileSync(join(repoRoot, path), 'utf8'))) {
        offences.push(`${path}:${line}: ${command.slice(0, 160)}`);
      }
    }
    assert.deepEqual(offences, [], `Use the signed-in gh CLI instead (see docs/architecture/ci.md):\n${offences.join('\n')}`);
  });
});
