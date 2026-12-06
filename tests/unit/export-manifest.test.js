// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4752 (plan-62ae5ffb item 3, the manifest half): every tracked path is classified by an `in` or
// `out` entry (a file, or a tree ending in `/`, each with a one-line `why`); `out` wins over `in`; a
// tracked path no entry covers refuses "unclassified". Every refusal is one type naming rule and path.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeWorkshop, refusalKeys, withBasics } from './helpers/export-workshop.js';
import { classifyPath, parseManifest, validateManifest } from '../../scripts/export/manifest.mjs';
import { ExportRefusal } from '../../scripts/export/refusal.mjs';

let shop;
afterEach(() => shop?.cleanup());

const entry = (path, why = 'A reason.') => ({ path, why });

describe('export manifest: classification through the pipeline', () => {
  test('an unclassified top-level file refuses, naming the path, and nothing is staged', () => {
    shop = makeWorkshop();
    shop.commitManifest({ in: [entry('README.md'), entry('lib/')], out: [entry('scripts/export/')] });
    shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n' });
    shop.commitLock(['README.md', 'lib/a.js']);
    shop.commit({ 'NOTES.md': 'a new top-level file nobody classified\n' });

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), ['unclassified NOTES.md']);
    assert.ok(result.refusals.every(r => r instanceof ExportRefusal));
    assert.match(result.refusals[0].message, /no manifest entry/);
    assert.equal(result.stageDir, null);
  });

  test('out beats in: an out file inside an in tree stays out', () => {
    shop = makeWorkshop();
    shop.commitManifest({
      in: [entry('README.md'), entry('lib/')],
      out: [entry('lib/private.js'), entry('scripts/export/')],
    });
    shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n', 'lib/private.js': 'private\n' });
    shop.commitLock(['README.md', 'lib/a.js']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.deepEqual(result.shipped, withBasics(['README.md', 'lib/a.js']));
    assert.equal(existsSync(join(result.stageDir, 'lib/private.js')), false);
  });

  test('out beats in: an in file inside an out tree stays out', () => {
    shop = makeWorkshop();
    shop.commitManifest({
      in: [entry('README.md'), entry('notes/keep.md')],
      out: [entry('notes/'), entry('scripts/export/')],
    });
    shop.commit({ 'README.md': '# W\n', 'notes/keep.md': 'k\n', 'notes/other.md': 'o\n' });
    shop.commitLock(['README.md']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.deepEqual(result.shipped, withBasics(['README.md']));
    assert.equal(existsSync(join(result.stageDir, 'notes')), false);
  });

  test('a missing manifest refuses, naming its path', () => {
    shop = makeWorkshop();
    shop.commit({ 'README.md': '# W\n' });
    const result = shop.run();
    assert.deepEqual(refusalKeys(result), ['manifest scripts/export/manifest.json']);
  });

  test('a file entry that names a tree refuses: a tree entry ends in /', () => {
    shop = makeWorkshop();
    shop.commitManifest({ in: [entry('README.md'), entry('lib')], out: [entry('scripts/export/')] });
    shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n' });
    const result = shop.run();
    assert.ok(refusalKeys(result).includes('manifest lib'), refusalKeys(result).join('\n'));
  });
});

describe('export manifest: validation', () => {
  const keys = refusals => refusals.map(r => `${r.rule} ${r.path}`).sort();

  test('a well-formed manifest has no refusals', () => {
    assert.deepEqual(validateManifest({ in: [entry('README.md'), entry('lib/')], out: [entry('.env')] }), []);
  });

  test('an entry without a why, or with a why longer than one line, refuses', () => {
    const got = validateManifest({ in: [{ path: 'a.md' }, entry('b.md', ''), entry('c.md', 'two\nlines')], out: [] });
    assert.deepEqual(keys(got), ['manifest a.md', 'manifest b.md', 'manifest c.md']);
  });

  test('a path that is absolute, climbs, has empty or dot segments, or is a bare / refuses', () => {
    const bad = ['/etc/passwd', '../x', 'a/../b', './a', 'a//b', '/', 'a/./b', ''];
    const got = validateManifest({ in: bad.map(p => entry(p)), out: [] });
    assert.equal(got.length, bad.length, keys(got).join('\n'));
  });

  test('the same path in two entries refuses', () => {
    const got = validateManifest({ in: [entry('lib/')], out: [entry('lib/')] });
    assert.deepEqual(keys(got), ['manifest lib/']);
  });

  test('an unknown key at the top or on an entry refuses, so a typo never passes silently', () => {
    const got = validateManifest({ in: [{ path: 'a.md', why: 'x', wyh: 'typo' }], out: [], inn: [] });
    assert.deepEqual(keys(got), ['manifest a.md', 'manifest scripts/export/manifest.json']);
  });

  test('in and out must be lists', () => {
    assert.deepEqual(keys(validateManifest({ in: {} })), ['manifest scripts/export/manifest.json', 'manifest scripts/export/manifest.json']);
  });

  test('text that is not JSON refuses, naming the manifest path', () => {
    const { manifest, refusals } = parseManifest('{ not json');
    assert.equal(manifest, null);
    assert.deepEqual(keys(refusals), ['manifest scripts/export/manifest.json']);
  });

  test('classifyPath: out wins over in, a tree covers what is under it, nothing covers the rest', () => {
    const m = { in: [entry('lib/'), entry('docs/keep.md')], out: [entry('lib/secret/'), entry('docs/')] };
    assert.equal(classifyPath(m, 'lib/a.js').verdict, 'in');
    assert.equal(classifyPath(m, 'lib/secret/b.js').verdict, 'out');
    assert.equal(classifyPath(m, 'docs/keep.md').verdict, 'out');
    assert.equal(classifyPath(m, 'libx/a.js').verdict, null);
    assert.equal(classifyPath(m, 'README.md').verdict, null);
  });
});
