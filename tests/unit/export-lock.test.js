// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4752 (plan-62ae5ffb item 3, the lock half): scripts/export/in.lock lists every path that goes. A
// path the manifest includes but the lock lacks refuses until `--refresh-lock` writes it (and the diff
// is committed); a lock line for a path that no longer goes refuses too, so the lock stays exact.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeWorkshop, refusalKeys, withBasics } from './helpers/export-workshop.js';
import { formatLock, parseLock } from '../../scripts/export/lock.mjs';
import { LOCK_PATH } from '../../scripts/export/paths.mjs';
import { HEADER_BY_EXT } from '../../scripts/codemods/add-spdx-header.mjs';

let shop;
afterEach(() => shop?.cleanup());

const MANIFEST = {
  in: [{ path: 'README.md', why: 'Front page.' }, { path: 'lib/', why: 'Product code.' }],
  out: [{ path: 'scripts/export/', why: 'The export tool.' }],
};

function lockedShop() {
  shop = makeWorkshop();
  shop.commitManifest(MANIFEST);
  shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n' });
  shop.commitLock(['README.md', 'lib/a.js']);
  return shop;
}

describe('export lock', () => {
  test('a new file under an included tree refuses until --refresh-lock writes it', () => {
    lockedShop();
    shop.commit({ 'lib/new.js': 'export const fresh = 1;\n' }, 'a new file under lib/');

    const before = shop.run();
    assert.deepEqual(refusalKeys(before), ['lock-missing lib/new.js']);
    assert.match(before.refusals[0].message, /--refresh-lock/);
    assert.equal(before.stageDir, null);

    const refreshed = shop.run({ refreshLock: true });
    assert.deepEqual(refusalKeys(refreshed), []);
    assert.equal(refreshed.stageDir, null, 'a refresh writes the lock; it stages nothing');
    assert.equal(shop.lockOnDisk(), formatLock(withBasics(['README.md', 'lib/a.js', 'lib/new.js'])));

    // Not yet committed: the source commit's lock still lacks it.
    assert.deepEqual(refusalKeys(shop.run()), ['lock-missing lib/new.js']);

    shop.commit({ [LOCK_PATH]: shop.lockOnDisk() }, 'commit the lock diff');
    const after = shop.run();
    assert.deepEqual(refusalKeys(after), []);
    // The commit's bytes, with the licence tag the stage adds to an untagged source file (LIN-1651).
    assert.equal(readFileSync(join(after.stageDir, 'lib/new.js'), 'utf8'), `${HEADER_BY_EXT['.js']}\nexport const fresh = 1;\n`);
  });

  test('a lock line for a path that no longer goes refuses lock-stale', () => {
    lockedShop();
    shop.commit({ 'lib/a.js': null }, 'delete lib/a.js');
    const result = shop.run();
    assert.deepEqual(refusalKeys(result), ['lock-stale lib/a.js']);
  });

  test('a missing lock refuses every included path until refreshed', () => {
    shop = makeWorkshop();
    shop.commitManifest(MANIFEST);
    shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n' });
    assert.deepEqual(refusalKeys(shop.run()), withBasics(['lib/a.js']).map(p => `lock-missing ${p}`).sort());
  });

  test('--refresh-lock does not write while a path is unclassified', () => {
    lockedShop();
    shop.commit({ 'TODO.txt': 'unclassified\n' });
    const before = shop.lockOnDisk();
    const result = shop.run({ refreshLock: true });
    assert.deepEqual(refusalKeys(result), ['unclassified TODO.txt']);
    assert.equal(shop.lockOnDisk(), before);
  });

  test('an included lock lists itself after a refresh', () => {
    shop = makeWorkshop();
    shop.commitManifest({ ...MANIFEST, in: [...MANIFEST.in, { path: LOCK_PATH, why: 'Ships the lock.' }], out: [{ path: 'scripts/export/manifest.json', why: 'x' }, { path: 'scripts/export/denylist.json', why: 'The rules data.' }] });
    shop.commit({ 'README.md': '# W\n', 'lib/a.js': 'a\n' });
    shop.run({ refreshLock: true });
    assert.equal(shop.lockOnDisk(), formatLock(withBasics([LOCK_PATH, 'README.md', 'lib/a.js'])));
    shop.commit({ [LOCK_PATH]: shop.lockOnDisk() });
    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.ok(existsSync(join(result.stageDir, LOCK_PATH)));
  });

  test('parseLock ignores comments and blank lines and reads CRLF; formatLock sorts and round-trips', () => {
    const text = formatLock(['b.js', 'a.js']);
    assert.deepEqual([...parseLock(text).paths], ['a.js', 'b.js']);
    assert.deepEqual([...parseLock('# c\r\n\r\nx.js\r\n').paths], ['x.js']);
    assert.deepEqual(parseLock('x.js\nx.js\n').refusals.map(r => `${r.rule} ${r.path}`), ['lock x.js']);
  });
});
