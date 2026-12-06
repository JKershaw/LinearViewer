// SPDX-License-Identifier: AGPL-3.0-or-later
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
import { STEPS, stageStep } from '../../scripts/export/pipeline.mjs';
import { buildStage, withLicenceTag } from '../../scripts/export/stage.mjs';
import { HEADER_BY_EXT } from '../../scripts/codemods/add-spdx-header.mjs';

const SPDX_JS = HEADER_BY_EXT['.js'];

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
    // The commit's bytes, plus the licence tag the stage adds (see 'the licence tag' below).
    assert.equal(readFileSync(join(result.stageDir, 'lib/a.js'), 'utf8'), `${SPDX_JS}\nexport const a = 1;\n`);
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

describe('export staging: only plain files ship, and the stage holds exactly the selection', () => {
  test('a symlink under an included tree refuses as entry-kind, and nothing is staged', () => {
    baseShop();
    shop.untracked({ 'target.txt': 'a.js' });
    const blob = shop.git('hash-object', '-w', 'target.txt').trim();
    shop.git('update-index', '--add', '--cacheinfo', `120000,${blob},lib/link.js`);
    shop.git('commit', '-q', '-m', 'a symlink under lib/');
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), ['entry-kind lib/link.js']);
    assert.equal(result.stageDir, null);
    assert.deepEqual(result.shipped, []);
  });

  // The stage step's guard is exercised with a builder that leaves the stage different from the
  // selection after the real one has run: the guard must refuse, whichever way they differ.
  const withBuilder = build => shop.run({ steps: STEPS.map(s => (s.name === 'stage' && !s.gate ? stageStep(build) : s)) });

  test('a selected file that git ls-files in the stage does not list refuses as stage', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    const result = withBuilder((repo, entries, dir) => {
      buildStage(repo, entries, dir);
      shop.git('-C', dir, 'rm', '-q', '--cached', '--', 'lib/a.js');
    });
    assert.deepEqual(refusalKeys(result), ['stage lib/a.js']);
    assert.match(result.refusals[0].message, /does not list it/);
  });

  test('a file in the stage that was not selected refuses as stage', () => {
    baseShop();
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js']);
    const result = withBuilder((repo, entries, dir) => {
      buildStage(repo, entries, dir);
      writeFileSync(join(dir, 'stray.txt'), 'not selected\n');
      shop.git('-C', dir, 'add', '-f', '--', 'stray.txt');
    });
    assert.deepEqual(refusalKeys(result), ['stage stray.txt']);
    assert.match(result.refusals[0].message, /not selected/);
  });
});

// LIN-1651, decision-331202b0: tests/unit/licence.test.js only warns about an untagged source file,
// so the public tree's guarantee lives here. Every covered file the stage writes carries the SPDX
// line, whether or not the source commit does; the release tree is built from the stage's index.
describe('export staging: the licence tag', () => {
  test('an untagged source file comes out tagged; a tagged one, a shebang and a non-source file keep their bytes', () => {
    const tagged = `${SPDX_JS}\nexport const t = 1;\n`;
    baseShop({
      'lib/t.js': tagged,
      'lib/run.sh': '#!/bin/sh\necho hi\n',
      'lib/style.css': 'a { b: c; }\n',
      'lib/data.json': '{"x":1}\n',
    });
    shop.commitLock(['.gitignore', 'README.md', 'lib/a.js', 'lib/data.json', 'lib/run.sh', 'lib/style.css', 'lib/t.js']);

    const result = shop.run();
    assert.deepEqual(refusalKeys(result), []);
    const staged = f => readFileSync(join(result.stageDir, f), 'utf8');
    assert.equal(staged('lib/a.js'), `${SPDX_JS}\nexport const a = 1;\n`);
    assert.equal(staged('lib/run.sh'), `#!/bin/sh\n${HEADER_BY_EXT['.sh']}\necho hi\n`);
    assert.equal(staged('lib/style.css'), `${HEADER_BY_EXT['.css']}\na { b: c; }\n`);
    assert.equal(staged('lib/t.js'), tagged);
    assert.equal(staged('lib/data.json'), '{"x":1}\n');
    assert.deepEqual(result.tagged, ['lib/a.js', 'lib/run.sh', 'lib/style.css']);
    // The index (what the release commits) holds the tagged bytes, not the source's.
    assert.equal(shop.git('-C', result.stageDir, 'show', ':lib/a.js'), staged('lib/a.js'));
  });

  test('withLicenceTag follows the codemod\'s coverage: excluded trees and node_modules keep their bytes', () => {
    const src = Buffer.from('x();\n');
    for (const p of ['docs/x.js', 'experiments/y.mjs', 'scripts/eval/fixtures/z.js', 'lib/node_modules/q.js', '.github/w.js', 'lib/a.md']) {
      const out = withLicenceTag(p, src);
      assert.equal(out.tagged, false, p);
      assert.equal(out.bytes, src, p);
    }
    assert.equal(withLicenceTag('lib/a.mjs', src).bytes.toString('utf8'), `${HEADER_BY_EXT['.mjs']}\nx();\n`);
  });
});
