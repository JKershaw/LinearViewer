// LIN-4627 (R4 of LIN-4617): the retired-names census, widened to every tracked file. LIN-4624 (R1) wrote it over the
// code Harbour runs while the old names were still a compatibility window; R4 ended the window, so no tracked file of
// either kind (code, tests, fixtures, scripts, live docs, area notes, prompts) names a retired name outside the
// allowlist below. The names are the code-side glossary's (lib/retired-wire-names.js `SPELLED_RETIRED_NAMES`, the
// stored and wire names a census can match by spelling, and `RETIRED_CODE_NAMES`, the modules and helpers the rename
// deleted), read from there so this file spells none of them.
//
// The allowlist: the glossary, the migration and its tests, and the one refusal table and its tests, each with its
// reason. The frozen list: material that records what was true when it was written, skipped with its reason; each
// listed path must still exist. The cut is agreed: decision-5be74181 (answers question-f33db76e) takes the named
// exclusion list, with the refusal table and its tests allowed beside the glossary and the migration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RETIRED_CODE_NAMES, SPELLED_RETIRED_NAMES } from '../../lib/retired-wire-names.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

export const RETIRED = Object.freeze([...SPELLED_RETIRED_NAMES, ...RETIRED_CODE_NAMES]);

/** Files allowed to spell a retired name, each with its reason. */
export const ALLOWED = new Map([
  ['docs/architecture/runs-and-steps.md', 'the glossary: its rename table names each old name beside the new one'],
  ['lib/stored-key-migration.js', 'the stored-key migration (R3): its rename table names each old key it renames'],
  ['scripts/migrate-stored-keys-lin4626.mjs', 'the migration\'s operator script (R3), which runs that table'],
  ['tests/unit/lin-4626-stored-key-migration.test.js', 'the migration\'s tests: documents seeded under the old keys it renames'],
  ['lib/retired-wire-names.js', 'the one refusal table (R4) and the code-side glossary: each retired name and its replacement'],
  ['tests/unit/lin-4627-retired-wire-names.test.js', 'the refusal table\'s tests: each input sent the old name, refused 422']
]);

/**
 * Frozen material, skipped by prefix with its reason (agreed by decision-5be74181, which answers question-f33db76e).
 * Rewriting any of it would change what it recorded.
 */
export const FROZEN = new Map([
  ['docs/papers/', 'papers and their evidence: captured production data and reports, as recorded'],
  ['docs/reviews/', 'review reports and their _evidence dumps: captured production data, as recorded'],
  ['experiments/', 'experiment arms, replays and pinned copies of origin-main source the replays compare against'],
  ['docs/operator-execution.md', 'a LIN-3204 operator audit trace: the index listing a command printed, as recorded'],
  ['docs/plans/', 'plans, designs and survey research of record, quoting the code as it stood'],
  ['scripts/eval/fixtures/', 'recorded eval history (ticket text quoted as captured); the LIN-4529 census skips it for the same reason'],
  // LIN-4617 (finding-071a00da) retired the run domain's "session" names; these two quote them as they were recorded.
  ['plans/', 'design notes of record (LIN-1258, LIN-1412), quoting the code as it stood, like docs/plans/'],
  ['tests/fixtures/walk-8/', 'recorded ticket comments and findings, replayed as captured']
]);

const escape = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pattern = new RegExp(`(?<![\\w-])(${RETIRED.map(escape).join('|')})(?![\\w-])`, 'g');
const isFrozen = (file) => [...FROZEN.keys()].some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));

/** Every retired name in `files` outside the allowlist and the frozen list, as "file:line name". */
export function retiredNameHits(files, read = (f) => readFileSync(join(ROOT, f), 'utf8')) {
  const hits = [];
  for (const file of files) {
    if (ALLOWED.has(file) || isFrozen(file)) continue;
    let text;
    try { text = read(file); } catch { continue; } // a tracked file deleted in the working tree
    if (typeof text !== 'string' || text.includes('\0')) continue; // binary
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(pattern)) hits.push(`${file}:${i + 1} ${m[1]}`);
    });
  }
  return hits;
}

const tracked = () => execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

test('LIN-4627: no tracked file names a retired name outside the allowlist and the frozen list', () => {
  const hits = retiredNameHits(tracked());
  assert.deepEqual(hits, [], `${hits.length} retired names; use the new name (docs/architecture/runs-and-steps.md):\n${hits.join('\n')}`);
});

test('LIN-4627: every allowlisted file is tracked and still needs its place', () => {
  const files = new Set(tracked());
  for (const [file, why] of ALLOWED) {
    assert.ok(files.has(file), `${file} is allowlisted (${why}) but not tracked`);
    assert.match(readFileSync(join(ROOT, file), 'utf8'), new RegExp(pattern.source), `${file} no longer names a retired name: drop it from the allowlist`);
  }
});

test('LIN-4627: every frozen path still exists', () => {
  for (const [path, why] of FROZEN) assert.ok(existsSync(join(ROOT, path)), `${path} is listed as frozen (${why}) but does not exist`);
});

test('LIN-4627: the census sees a planted name in any file, and the allowlist and frozen list hide only their own files', () => {
  const [stored, code] = [SPELLED_RETIRED_NAMES[0], RETIRED_CODE_NAMES.find((n) => /^[a-z]/i.test(n))];
  const files = { 'tests/unit/x.test.js': `row.${stored};`, 'docs/x.md': `use ${code}`, 'lib/retired-wire-names.js': stored, 'docs/plans/x.md': stored };
  assert.deepEqual(retiredNameHits(Object.keys(files), (f) => files[f]), [`tests/unit/x.test.js:1 ${stored}`, `docs/x.md:1 ${code}`]);
  assert.deepEqual(retiredNameHits(['lib/x.js'], () => `const ${stored}s = 1; const stepId = 2;`), [], 'a longer word and a new name are not hits');
});
