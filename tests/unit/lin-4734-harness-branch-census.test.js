// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4734: every harness fact lives in one table (lib/dispatch-harnesses.js), and every place that behaves by harness
 * reads its row. This census searches lib/, routes/, public/ and server.js for a harness id written into code as a
 * branch or a list: a comparison (`=== 'opencode'`, `'codex' !==`), a `case`, an `includes('…')`, a list that holds it
 * (`['opencode']`), an object key (`'claude-code':`, `opencode:`), or a property read (`.opencode`). Before the table,
 * those branches had an `else` that meant "the other harness", so a third harness was silently treated as one of two.
 *
 * What it does not see: an id built at run time, or one inside prose (a template string's words). Comment lines are
 * skipped. A place the search finds is either routed through the table or added to ALLOWED below with its reason.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4734-harness-branch-census.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESS_IDS } from '../../lib/dispatch-harnesses.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OWNER = 'lib/dispatch-harnesses.js';

/**
 * Places allowed to name a harness in code, each with why it is not a dispatch decision. Keyed `file:needle`, where the
 * needle is a substring of the matched line, so a new branch in the same file still fails.
 */
const ALLOWED = Object.freeze({
  // LEGACY (LIN-4203): reads the harness an OLD usage snapshot reported; it decides no dispatch and is dated for deletion.
  "lib/row-usage.js:usage?.harness !== 'opencode'": 'legacy usage reader (LIN-4203)',
  // The runs-on line's LIN-3992 rule: Claude Code is said once on the line, because its model words already say it. It
  // reads the words; another harness (opencode, Codex) shows its label, which is right.
  "public/prompt-section.js:preview.harness !== 'claude-code'": 'runs-on line wording (LIN-3992)',
  // The styleguide's sample words: an example of each harness's words, rendered for the page, not a branch.
  "lib/render-styleguide.js:routingWords({ harness: 'opencode'": 'styleguide sample'
});

/** The ids the shape tests below use, whatever the table holds today. */
const SAMPLE_IDS = ['claude-code', 'opencode', 'codex'];

const SOURCE_DIRS = ['lib', 'routes', 'public'];
const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return walk(path);
  return /\.(js|mjs)$/.test(name) && !/\.min\.js$/.test(name) ? [path] : [];
});
const files = [...SOURCE_DIRS.flatMap((d) => walk(join(ROOT, d))), join(ROOT, 'server.js')];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The patterns that make a harness id a branch or a list, for one id. */
function patternsFor(id) {
  const q = `['"\`]${esc(id)}['"\`]`;
  const pats = [
    new RegExp(`(===|!==|==|!=)\\s*${q}`),
    new RegExp(`${q}\\s*(===|!==|==|!=)`),
    new RegExp(`\\bcase\\s+${q}`),
    new RegExp(`\\.includes\\(\\s*${q}`),
    new RegExp(`\\[\\s*${q}\\s*[,\\]]`),
    new RegExp(`,\\s*${q}\\s*\\]`),
    new RegExp(`(^|[{,(]|\\s)${q}\\s*:(?!:)`)
  ];
  if (/^[A-Za-z_$][\w$]*$/.test(id)) {
    pats.push(new RegExp(`(^|[{,])\\s*${esc(id)}\\s*:(?!:)`));
    pats.push(new RegExp(`\\.${esc(id)}\\b(?![.-]\\w)`));
  }
  return pats;
}

/** Every line, outside the owner, that names a harness in code: `[{ file, line, text }]`. */
export function harnessBranches(ids = HARNESS_IDS, sources = files) {
  const found = [];
  const byId = ids.map((id) => patternsFor(id));
  for (const path of sources) {
    const file = relative(ROOT, path);
    if (file === OWNER) continue;
    readFileSync(path, 'utf8').split('\n').forEach((text, i) => {
      const trimmed = text.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;
      if (byId.some((pats) => pats.some((p) => p.test(text)))) found.push({ file, line: i + 1, text: trimmed });
    });
  }
  return found;
}

const isAllowed = ({ file, text }) => Object.keys(ALLOWED).some((key) => {
  const at = key.indexOf(':');
  return key.slice(0, at) === file && text.includes(key.slice(at + 1));
});

describe('no harness branch outside the harness table (LIN-4734)', () => {
  test('every harness id in code is in lib/dispatch-harnesses.js or a named exception', () => {
    const stray = harnessBranches().filter((hit) => !isAllowed(hit));
    assert.deepEqual(stray.map((h) => `${h.file}:${h.line}: ${h.text}`), []);
  });

  test('every exception still matches a line, so a stale one is removed', () => {
    const hits = harnessBranches();
    for (const key of Object.keys(ALLOWED)) {
      const at = key.indexOf(':');
      assert.ok(hits.some((h) => h.file === key.slice(0, at) && h.text.includes(key.slice(at + 1))), `stale exception: ${key}`);
    }
  });

  test('the census sees each shape it claims to (it fails on a hand-written branch)', () => {
    const shapes = [
      "if (harness === 'opencode') return x;",
      "return 'codex' !== harness;",
      "case 'claude-code':",
      "if (list.includes('opencode')) {",
      "export const NO_EFFORT = Object.freeze(['opencode']);",
      "const both = ['claude-code', 'codex'];",
      "const map = { 'claude-code': 1 };",
      '  opencode: [...LIST],',
      'const list = block.curated.opencode;'
    ];
    for (const text of shapes) {
      assert.ok(SAMPLE_IDS.some((id) => patternsFor(id).some((p) => p.test(text))), `not seen: ${text}`);
    }
  });

  test('it does not flag a harness named only in prose or as a value', () => {
    const quiet = [
      "const DEFAULT = 'claude-code';",
      "harness: 'claude-code',",
      "return usage?.harness || 'claude-code';",
      "'opencode has no subagents, so it cannot be this runner.'"
    ];
    for (const text of quiet) {
      assert.ok(!SAMPLE_IDS.some((id) => patternsFor(id).some((p) => p.test(text))), `flagged: ${text}`);
    }
  });
});
