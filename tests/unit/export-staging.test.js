// LIN-4752 (plan-62ae5ffb items 1-2): the export's source is a commit, and the stage is a fresh git
// work tree with every shipped file added before anything runs on it. Witness: an untracked file
// (an `.env`, a local `data/` folder) never ships, even when the manifest names it.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorkshop, refusalKeys, stagedByGit, withBasics } from './helpers/export-workshop.js';
import { LOCK_PATH, MANIFEST_PATH } from '../../scripts/export/paths.mjs';

const MANIFEST = {
  in: [
    { path: 'README.md', why: 'The front page.' },
    { path: 'lib/', why: 'The product code.' },
    { path: '.env', why: 'Planted: an in entry for a file git does not track.' },
    { path: 'data/', why: 'Planted: an in entry for a folder that is local-only unless tracked.' },
    { path: '.gitignore', why: 'Ships so the stage ignores what the source ignores.' },
  ],
  out: [{ path: 'scripts/export/', why: 'The export tool itself.' }],
};

let shop;
afterEach(() => shop?.cleanup());

function baseShop(extra = {}) {
  shop = makeWorkshop();
  shop.commitManifest(MANIFEST);
  shop.commit({ 'README.md': '# Workshop\n', 'lib/a.js': 'export const a = 1;\n', '.gitignore': '.env\ndata/\n', ...extra });
  return shop;
}

describe('export staging: the source is a commit', () => {
  test('an untracked file never ships, even when the manifest includes it', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    shop.untracked({ '.env': 'TOKEN=planted-secret\n', 'data/rows.json': '{"planted":true}\n', 'lib/untracked.js': 'x\n' });

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.deepEqual(result.shipped, withBasics(['.gitignore', 'README.md', 'lib/a.js']));
    assert.equal(existsSync(join(result.stageDir, '.env')), false);
    assert.equal(existsSync(join(result.stageDir, 'data')), false);
    assert.equal(existsSync(join(result.stageDir, 'lib/untracked.js')), false);
  });

  test('a working-tree edit to a tracked file does not ship: the commit content does', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    shop.untracked({ 'lib/a.js': 'export const a = "edited, not committed";\n' });

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.equal(readFileSync(join(result.stageDir, 'lib/a.js'), 'utf8'), 'export const a = 1;\n');
  });

  test('the default source is origin/main: a later local commit does not ship', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    shop.publishOriginMain();
    shop.commit({ 'lib/later.js': 'export const later = 1;\n' }, 'local, not on origin/main');

    const result = shop.run({ source: undefined });
    assert.deepEqual(refusalKeys(result), []);
    assert.equal(result.commit, shop.git('rev-parse', 'origin/main').trim());
    assert.equal(existsSync(join(result.stageDir, 'lib/later.js')), false);
  });

  test('a source that is not a commit refuses, naming the source', () => {
    baseShop();
    const result = shop.run({ source: 'no-such-ref' });
    assert.deepEqual(refusalKeys(result), ['source no-such-ref']);
    assert.equal(result.stageDir, null);
  });
});

describe('export staging: the stage is a fresh git work tree, added before anything runs', () => {
  test('git ls-files in the stage lists every shipped file, including a tracked file under an ignored folder', () => {
    baseShop({ 'data/tracked.json': '{"tracked":true}\n' });
    shop.commitLock(['.gitignore', 'README.md', 'data/tracked.json', 'lib/a.js']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    // .gitignore ships and says data/; a plain `git add -A` would leave data/tracked.json out of
    // git ls-files, and the censuses that read it would never see the file.
    assert.deepEqual(stagedByGit(result.stageDir), withBasics(['.gitignore', 'README.md', 'data/tracked.json', 'lib/a.js']));
    assert.deepEqual(result.shipped, stagedByGit(result.stageDir));
  });

  test('an executable file keeps its mode in the stage', () => {
    baseShop({ 'lib/run.sh': '#!/bin/sh\necho hi\n' });
    shop.git('update-index', '--chmod=+x', 'lib/run.sh');
    shop.git('commit', '-q', '-m', 'exec');
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js', 'lib/run.sh']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.equal(statSync(join(result.stageDir, 'lib/run.sh')).mode & 0o111, 0o111);
  });

  test('a stage directory that is not empty refuses, and nothing is written into it', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    const used = mkdtempSync(join(tmpdir(), 'export-used-stage-'));
    writeFileSync(join(used, 'leftover.txt'), 'from a previous run\n');
    try {
      const result = shop.run({ stageDir: used });
      assert.deepEqual(refusalKeys(result), [`stage ${used}`]);
      assert.equal(existsSync(join(used, 'README.md')), false);
    } finally {
      rmSync(used, { recursive: true, force: true });
    }
  });

  test('the manifest and lock are read from the source commit, not the working tree', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    // A working-tree manifest that would ship everything must change nothing.
    shop.untracked({ [MANIFEST_PATH]: JSON.stringify({ in: [{ path: 'scripts/', why: 'x' }], out: [] }) });
    shop.untracked({ [LOCK_PATH]: '' });
    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    assert.deepEqual(result.shipped, withBasics(['.gitignore', 'README.md', 'lib/a.js']));
  });
});
