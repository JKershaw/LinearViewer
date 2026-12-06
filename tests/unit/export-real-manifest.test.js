// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4754: the real export manifest keeps what the export promises (LIN-4607). Read from the working
// tree, so a manifest edit that breaks a promise fails here before the release does:
//   - the rules data file, the manifest and the lock are out, and never in the lock;
//   - dispatcher/ is pinned out naming its clean-up tickets;
//   - LIN-1651's licence files and the release's required root files are in;
//   - the papers list ships empty until LIN-4609 clears a paper;
//   - the paths finding-750776a0 asks for are classified as it asks.
// Whether the lock matches the tree is checked at release time, not here: a CI check would fail every
// PR that adds a file under an included tree (plan-4c992e32 item 3).
// Withheld from releases like the other export tests (scripts/export/manifest.json).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyPath, parseManifest } from '../../scripts/export/manifest.mjs';
import { parseLock } from '../../scripts/export/lock.mjs';
import { LOCK_PATH, MANIFEST_PATH, RULES_DATA_PATH } from '../../scripts/export/paths.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { manifest, refusals } = parseManifest(readFileSync(join(ROOT, MANIFEST_PATH), 'utf8'));
const verdict = path => classifyPath(manifest, path).verdict;

describe('the real export manifest (LIN-4754)', () => {
  test('it is valid', () => {
    assert.deepEqual(refusals.map(String), []);
  });

  test('the rules data file, the manifest and the lock are out, and the lock never lists them', () => {
    const { paths } = parseLock(readFileSync(join(ROOT, LOCK_PATH), 'utf8'));
    for (const p of [RULES_DATA_PATH, MANIFEST_PATH, LOCK_PATH]) {
      assert.equal(verdict(p), 'out', p);
      assert.equal(paths.has(p), false, `${p} is in ${LOCK_PATH}`);
    }
  });

  test('dispatcher/ is pinned out, naming LIN-4723 and LIN-4724', () => {
    const entry = manifest.out.find(e => e.path === 'dispatcher/');
    assert.ok(entry, 'an out entry for dispatcher/');
    assert.match(entry.pinned ?? '', /LIN-4723/);
    assert.match(entry.pinned ?? '', /LIN-4724/);
  });

  test('the licence files and the required root files are in', () => {
    for (const p of ['LICENSE', 'CONTRIBUTING.md', 'public/fonts/OFL.txt', 'README.md', 'package.json']) assert.equal(verdict(p), 'in', p);
  });

  test('the papers list is empty until LIN-4609 clears a paper', () => {
    assert.deepEqual(manifest.papers, []);
  });

  test('finding-750776a0: the workshop test home\'s needs are in, the workshop suites out', () => {
    for (const p of ['playwright.config.js', 'package.json', 'scripts/survey-tests-mutate.mjs', 'tests/probes/move-probe.mjs',
      'tests/unit/lib/workshop-roots.js', 'scripts/export/paths.mjs']) {
      assert.equal(verdict(p), 'in', p);
    }
    for (const p of ['tests/unit/workshop/x.test.js', 'tests/e2e/workshop/x.spec.js']) assert.equal(verdict(p), 'out', p);
  });
});
