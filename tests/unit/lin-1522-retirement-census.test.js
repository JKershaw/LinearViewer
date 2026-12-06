// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1522: the retirement census for the credential-encryption slice (`docs/areas/platform-and-plumbing.md` asks each
 * piece to name what it retires). LIN-4659 (piece 1) moved every compare-and-set on a stored credential from a secret
 * value to an opaque revision stamp, so the names that said "compare the stored token" are retired: a CAS is
 * `putIfUnchanged` / `putIfUnchangedByConnection` / `mirrorCredentialIfUnchanged` on the record or row the caller read
 * (lib/owner-credential-store.js, lib/connection-store.js), and promotion carries the staged record's expectation, not a
 * copied token. Later pieces of the slice add their own rows.
 *
 * Built on the shared census scan (tests/unit/helpers/retirement-census.js, its roots and reasoned exclusions), with the
 * same per-file allowance and planted-mutation proof as the LIN-4529 census.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFiles, CENSUS_ROOTS, EXCLUDED_PREFIXES } from './helpers/retirement-census.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** This census's exclusions: the shared list, plus recorded eval history, kept as it is. */
export const EXCLUDED = Object.freeze({
  ...EXCLUDED_PREFIXES,
  'scripts/eval/fixtures/': 'recorded eval history (ticket text of its day), kept as it is',
});

/** The words this slice retires. */
export const RETIRED = Object.freeze([
  // LIN-4659 (piece 1): the value-keyed compare-and-set names. The CAS matches the revision stamp of the record read.
  { word: 'putIfRefreshToken', re: /\bputIfRefreshToken(?:ByConnection)?\b/ },
  { word: 'mirrorCredentialIfToken', re: /\bmirrorCredentialIfToken\b/ },
  { word: 'copiedRefreshToken', re: /\bcopiedRefreshToken\b/ },
]);

/** Files that keep a retired word, each with the words it may keep and the reason. */
export const ALLOW = Object.freeze({});

/**
 * Every retired word in the given files, outside the per-word allowance: `[{file, word, line}]`. Pure over the file
 * text, so the planted-mutation tests can run it over synthetic files.
 */
export function findRetired(files, { retired = RETIRED, allow = ALLOW } = {}) {
  const hits = [];
  for (const [file, text] of Object.entries(files)) {
    if (Object.keys(EXCLUDED).some((p) => file.startsWith(p))) continue;
    for (const { word, re } of retired) {
      if (allow[file]?.words.includes(word)) continue;
      const m = re.exec(text);
      if (!m) continue;
      hits.push({ file, word, line: text.slice(0, m.index).split('\n').length });
    }
  }
  return hits;
}

const censusFiles = () => scanFiles(ROOT, CENSUS_ROOTS, EXCLUDED);
const readAll = (files) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

describe('LIN-1522 retirement census: what the slice retires is gone from the tree', () => {
  test('no retired word outside the per-word allowance and the exclusions', () => {
    const hits = findRetired(readAll(censusFiles()));
    assert.deepStrictEqual(hits, [], `retired words still in the tree:\n${hits.map((h) => `  ${h.file}:${h.line} ${h.word}`).join('\n')}`);
  });

  test('the scan reads the stores and their callers', () => {
    const files = censusFiles();
    for (const f of ['lib/owner-credential-store.js', 'lib/connection-store.js', 'lib/connection-credential.js', 'lib/workspace-token-refresh.js', 'scripts/revert-connection-backed.js']) {
      assert.ok(files.includes(f), `${f} is scanned`);
    }
    assert.ok(!files.some((f) => f.startsWith('scripts/eval/fixtures/')), 'recorded eval fixtures are history and are not scanned');
  });

  test('each retired word has one row, a name and a pattern; every allowance is scanned and still needed', () => {
    const words = RETIRED.map((r) => r.word);
    assert.equal(new Set(words).size, words.length);
    const all = readAll(censusFiles());
    for (const [file, { words: allowed, reason }] of Object.entries(ALLOW)) {
      assert.ok(all[file] !== undefined, `${file} is allowed but not scanned`);
      for (const word of allowed) assert.ok(RETIRED.find((r) => r.word === word).re.test(all[file]), `${file} no longer holds ${word}`);
      assert.ok(reason.length > 20, `${file} needs a reason`);
    }
  });

  test('a planted retired word is seen, in a synthetic file and in a real store\'s text, one row per word', () => {
    const planted = {
      'lib/p1.js': 'await store.putIfRefreshToken(a, u, t, next);\n',
      'lib/p2.js': 'await store.putIfRefreshTokenByConnection(id, t, next);\n',
      'routes/p3.js': 'connectionStore.mirrorCredentialIfToken(id, token, creds);\n',
      'scripts/p4.mjs': 'const copiedRefreshToken = null;\n',
    };
    assert.deepStrictEqual(findRetired(planted).map((h) => `${h.file} ${h.word}`).sort(), [
      'lib/p1.js putIfRefreshToken',
      'lib/p2.js putIfRefreshToken',
      'routes/p3.js mirrorCredentialIfToken',
      'scripts/p4.mjs copiedRefreshToken',
    ]);
    const real = readFileSync(join(ROOT, 'lib/owner-credential-store.js'), 'utf8');
    assert.deepStrictEqual(findRetired({ 'lib/owner-credential-store.js': real }), [], 'unmutated, the store is clean');
    const hits = findRetired({ 'lib/owner-credential-store.js': `${real}\n// putIfRefreshToken\n` });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, real.split('\n').length + 1, 'the hit is on the line that was added');
  });

  test('an excluded prefix is skipped', () => {
    assert.deepStrictEqual(findRetired({ 'scripts/eval/fixtures/x.json': 'putIfRefreshToken\n' }), []);
    assert.deepStrictEqual(findRetired({ [['docs', 'plans', 'x.md'].join('/')]: 'putIfRefreshToken\n' }), []);
  });
});
