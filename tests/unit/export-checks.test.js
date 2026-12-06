// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4752 (plan-62ae5ffb items 4, 5 and 12): papers and archive files ship only one by one with a
// LIN-4609 clearance; a pinned-out path (dispatcher/) never lands and no in entry may overlap it; and
// the checks on the finished stage (imports, required root files, font licence, package.json files).
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OFL, makeWorkshop, refusalKeys } from './helpers/export-workshop.js';
import { validateManifest } from '../../scripts/export/manifest.mjs';
import { globToRegex, importSpecifiers, isOflText, resolveSpecifier } from '../../scripts/export/stage-checks.mjs';

let shop;
afterEach(() => shop?.cleanup());

const why = 'A reason.';
const PIN = 'LIN-4723/LIN-4724: the dispatcher stays out until its clean-up adds it.';
const BASE = {
  in: [{ path: 'lib/', why }, { path: 'docs/', why: 'Docs ship; papers and the archive inside are held.' }, { path: 'public/', why }],
  out: [{ path: 'scripts/export/', why: 'The export tool.' }, { path: 'dispatcher/', why: 'Not cleaned up yet.', pinned: PIN }],
};
const manifestWith = (extra = {}) => ({ ...BASE, ...extra, in: [...BASE.in, ...(extra.in ?? [])], out: [...BASE.out, ...(extra.out ?? [])] });

/** Commits a manifest and files, refreshes and commits the lock, and runs. */
function exportWith(files, manifest = manifestWith()) {
  shop = makeWorkshop();
  shop.commitManifest(manifest);
  shop.commit({ 'lib/a.js': 'export const a = 1;\n', 'dispatcher/run.js': 'export const run = 1;\n', ...files }, 'files');
  const refreshed = shop.run({ refreshLock: true });
  if (!refreshed.ok) return refreshed; // a manifest refusal stops before the lock
  shop.commit({ 'scripts/export/in.lock': shop.lockOnDisk() }, 'lock');
  return shop.run();
}

const paper = (path, figures = [], extra = {}) => ({ path, figures, 'cleared-by': 'decision-0000aaaa', ...extra });

const WOFF2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);

describe('export: pinned-out paths', () => {
  test('a pinned dispatcher/ folder never lands in the stage', () => {
    const result = exportWith({ 'dispatcher/lib/core.js': 'export const core = 1;\n' });
    assert.deepEqual(refusalKeys(result), []);
    assert.equal(existsSync(join(result.stageDir, 'dispatcher')), false);
    assert.ok(!result.shipped.some(p => p.startsWith('dispatcher/')));
  });

  test('an in entry inside a pinned path fails validation, and nothing is staged', () => {
    const result = exportWith({}, manifestWith({ in: [{ path: 'dispatcher/run.js', why: 'Planted: an in entry over a pinned path.' }] }));
    assert.deepEqual(refusalKeys(result), ['pinned dispatcher/run.js']);
    assert.match(result.refusals[0].message, /LIN-4723/);
    assert.equal(result.stageDir, null);
  });

  test('an in tree holding a pinned path fails validation', () => {
    const result = exportWith({ 'tools/x.js': 'x\n' }, {
      in: [{ path: 'lib/', why }, { path: 'tools/', why: 'Planted: holds a pinned path.' }],
      out: [{ path: 'scripts/export/', why }, { path: 'dispatcher/', why, pinned: PIN }, { path: 'tools/private/', why, pinned: 'LIN-0000: planted pin.' }],
    });
    assert.deepEqual(refusalKeys(result), ['pinned tools/']);
  });

  test('a papers entry over a pinned path fails validation', () => {
    const result = exportWith({}, manifestWith({ papers: [paper('dispatcher/notes.md')] }));
    assert.ok(refusalKeys(result).includes('pinned dispatcher/notes.md'), refusalKeys(result).join('\n'));
  });

  test('pinned is a one-line note when present', () => {
    const got = validateManifest({ in: [], out: [{ path: 'a/', why, pinned: '' }, { path: 'b/', why, pinned: 'two\nlines' }, { path: 'c/', why, pinned: PIN }] });
    assert.deepEqual(got.map(r => `${r.rule} ${r.path}`), ['manifest a/', 'manifest b/']);
  });
});

describe('export: papers and the archive, named one by one with clearance', () => {
  const PAPER_FILES = {
    'docs/guide.md': '# Guide\n',
    'docs/papers/p1/paper.md': '# Paper one\n![fig](fig-1.svg)\n',
    'docs/papers/p1/fig-1.svg': '<svg/>\n',
    'docs/papers/p1/draft-notes.md': 'not part of the cleared paper\n',
    'docs/papers/p2/paper.md': '# Paper two, never cleared\n',
  };

  test('an uncleared paper is absent, with no out entry needed', () => {
    const result = exportWith(PAPER_FILES);
    assert.deepEqual(refusalKeys(result), []);
    assert.ok(result.shipped.includes('docs/guide.md'));
    assert.deepEqual(result.shipped.filter(p => p.startsWith('docs/papers/')), []);
  });

  test('a cleared paper ships with its figures, and nothing else of its folder', () => {
    const result = exportWith(PAPER_FILES, manifestWith({ papers: [paper('docs/papers/p1/paper.md', ['docs/papers/p1/fig-1.svg'])] }));
    assert.deepEqual(refusalKeys(result), []);
    assert.deepEqual(result.shipped.filter(p => p.startsWith('docs/papers/')), ['docs/papers/p1/fig-1.svg', 'docs/papers/p1/paper.md']);
  });

  test('a paper entry without cleared-by refuses', () => {
    const entry = { path: 'docs/papers/p1/paper.md', figures: ['docs/papers/p1/fig-1.svg'] };
    const result = exportWith(PAPER_FILES, manifestWith({ papers: [entry] }));
    assert.deepEqual(refusalKeys(result), ['paper docs/papers/p1/paper.md']);
    assert.match(result.refusals[0].message, /cleared-by/);
    assert.equal(result.stageDir, null);
  });

  test('a papers entry naming a file the source commit does not track refuses', () => {
    const result = exportWith(PAPER_FILES, manifestWith({ papers: [paper('docs/papers/p1/paper.md', ['docs/papers/p1/fig-2.svg'])] }));
    assert.deepEqual(refusalKeys(result), ['paper docs/papers/p1/fig-2.svg']);
  });

  test('docs/archive/ is held the same way', () => {
    const files = { 'docs/archive/1.html': '<p>one</p>\n', 'docs/archive/2.html': '<p>two</p>\n' };
    const held = exportWith(files);
    assert.deepEqual(refusalKeys(held), []);
    assert.deepEqual(held.shipped.filter(p => p.startsWith('docs/archive/')), []);
    shop.cleanup();
    const cleared = exportWith(files, manifestWith({ papers: [paper('docs/archive/1.html')] }));
    assert.deepEqual(refusalKeys(cleared), []);
    assert.deepEqual(cleared.shipped.filter(p => p.startsWith('docs/archive/')), ['docs/archive/1.html']);
  });

  test('an in entry inside a held tree refuses: those files ship only through the papers list', () => {
    const result = exportWith(PAPER_FILES, manifestWith({ in: [{ path: 'docs/papers/p2/paper.md', why: 'Planted: a back door.' }] }));
    assert.deepEqual(refusalKeys(result), ['paper docs/papers/p2/paper.md']);
  });

  test('papers shape: figures listed, cleared-by one token, known keys, one file each, no duplicates', () => {
    const got = validateManifest({
      in: [], out: [],
      papers: [
        { path: 'docs/papers/a.md', 'cleared-by': 'decision-1' },
        paper('docs/papers/b.md', [], { 'cleared-by': 'decision 1' }),
        paper('docs/papers/c.md', [], { extra: 1 }),
        paper('docs/papers/d/'),
        paper('docs/papers/e.md', ['docs/papers/b.md']),
        paper('docs/papers/f.md', ['docs/papers/f.svg']),
      ],
    });
    assert.deepEqual(got.map(r => `${r.rule} ${r.path}`).sort(), [
      'paper docs/papers/a.md', 'paper docs/papers/b.md', 'paper docs/papers/c.md', 'paper docs/papers/d/', 'paper docs/papers/e.md',
    ]);
  });
});

describe('export stage checks: imports', () => {
  test('an absolute specifier in a shipped public/ module names public/<x>: a withheld target refuses', () => {
    const result = exportWith(
      { 'public/a.js': "import { b } from '/b.js';\nexport const a = b;\n", 'public/b.js': 'export const b = 1;\n' },
      manifestWith({ out: [{ path: 'public/b.js', why: 'Planted: withheld but imported by absolute URL.' }] }),
    );
    assert.deepEqual(refusalKeys(result), ['import-missing public/a.js']);
    assert.equal(result.refusals[0].target, 'public/b.js');
  });

  test('an absolute specifier in a shipped public/ module passes when its target ships, and outside public/ it is not read', () => {
    const result = exportWith({
      'public/a.js': "import { b } from '/b.js';\nimport s from '/sub/c.js?v=2';\nexport const a = b;\n",
      'public/b.js': 'export const b = 1;\n',
      'public/sub/c.js': 'export default 1;\n',
      'lib/page.js': "import { gone } from '/gone.js';\nimport p from '//cdn.example/x.js';\n",
    });
    assert.deepEqual(refusalKeys(result), []);
  });

  test('a shipped file importing a withheld file refuses, naming both', () => {
    const result = exportWith(
      { 'lib/a.js': "import { secret } from './secret.js';\nexport const a = secret;\n", 'lib/secret.js': 'export const secret = 1;\n' },
      manifestWith({ out: [{ path: 'lib/secret.js', why: 'Planted: withheld but imported.' }] }),
    );
    assert.deepEqual(refusalKeys(result), ['import-missing lib/a.js']);
    assert.equal(result.refusals[0].target, 'lib/secret.js');
    assert.match(result.refusals[0].message, /lib\/secret\.js/);
  });

  test('export-from, require, dynamic import and side-effect import are all followed', () => {
    const result = exportWith({
      'lib/a.js': [
        "export { x } from './gone-export.js';",
        "const y = require('../lib/gone-require');",
        "const z = await import('./gone-dynamic.mjs');",
        "import './gone-side-effect.js';",
        "import {\n  multi,\n} from './gone-multiline.js';",
      ].join('\n') + '\n',
    });
    assert.deepEqual(refusalKeys(result), Array(5).fill('import-missing lib/a.js'));
    assert.deepEqual(result.refusals.map(r => r.target).sort(), [
      'lib/gone-dynamic.mjs', 'lib/gone-export.js', 'lib/gone-multiline.js', 'lib/gone-require', 'lib/gone-side-effect.js',
    ]);
  });

  test('bare packages, builtins, absolute URLs and present files pass; an extensionless require resolves', () => {
    const result = exportWith({
      'lib/a.js': [
        "import express from 'express';", "import fs from 'node:fs';", "import x from '@scope/pkg/sub.js';",
        "import page from '/lib/page.js';", "import { b } from './b.js';", "const c = require('./c');",
        "const d = await import(`./${name}.js`);",
      ].join('\n') + '\n',
      'lib/b.js': 'export const b = 1;\n',
      'lib/c.js': 'module.exports = 1;\n',
    });
    assert.deepEqual(refusalKeys(result), []);
  });

  // LIN-4754: shipped tests hold import-shaped text (census patterns, fixture sources, comments) for
  // paths nothing tracks; read as imports they refused every real release with no ticket to clear them.
  test('import-shaped text in a string, a template or a comment naming a path nothing tracks does not refuse', () => {
    const result = exportWith({
      'lib/a.js': [
        "// import { ghost } from './ghost-comment.js';",
        "/* export { x } from './ghost-block.js'; */",
        "const line = \"import { s } from './ghost-string.js';\";",
        "const src = `import './ghost-template.js';\nexport const y = require('../lib/ghost-require');`;",
        "const at = line.indexOf(\"await import('./routes/ghost.js')\");",
        'export const a = [line, src, at];',
      ].join('\n') + '\n',
    });
    assert.deepEqual(refusalKeys(result), []);
  });

  test('import-shaped text naming a tracked file the manifest withheld still refuses, as text', () => {
    const result = exportWith(
      {
        'lib/a.js': "const run = \"node -e \\\"import('./secret.js')\\\"\";\nexport const a = run;\n",
        'lib/secret.js': 'export const secret = 1;\n',
      },
      manifestWith({ out: [{ path: 'lib/secret.js', why: 'Planted: withheld, named in text.' }] }),
    );
    assert.deepEqual(refusalKeys(result), ['import-missing lib/a.js']);
    assert.equal(result.refusals[0].target, 'lib/secret.js');
    assert.match(result.refusals[0].message, /string or comment/);
  });

  test('a real import of a withheld tracked file refuses beside text that names a path nothing tracks', () => {
    const result = exportWith(
      {
        'lib/a.js': "import { secret } from './secret.js';\nconst t = \"import g from './ghost.js'\";\nexport const a = [secret, t];\n",
        'lib/secret.js': 'export const secret = 1;\n',
      },
      manifestWith({ out: [{ path: 'lib/secret.js', why: 'Planted: withheld but imported.' }] }),
    );
    assert.deepEqual(refusalKeys(result), ['import-missing lib/a.js']);
    assert.equal(result.refusals[0].target, 'lib/secret.js');
    assert.match(result.refusals[0].message, /^imports "\.\/secret\.js"/);
  });

  test('a file that does not parse fails closed: every import-shaped text counts as an import', () => {
    const result = exportWith({ 'lib/a.js': "this is not javascript {{{\n// import { ghost } from './ghost.js';\n" });
    assert.deepEqual(refusalKeys(result), ['import-missing lib/a.js']);
    assert.equal(result.refusals[0].target, 'lib/ghost.js');
  });

  test('codeImportSpecifiers reads real imports only; null when the source does not parse', async () => {
    const { codeImportSpecifiers } = await import('../../scripts/export/stage-checks.mjs');
    const src = [
      '#!/usr/bin/env node',
      "import a from './a.js';", "export * from '../b.js';", "export { c } from './c.js';",
      "const d = await import('./d.js');", 'const e = require(`./e.js`);', "const f = await import(`./${name}.js`);",
      "// import g from './g.js';", "const h = \"import h from './h.js'\";", "const i = `require('./i.js')`;",
    ].join('\n');
    assert.deepEqual([...codeImportSpecifiers(src)].sort(), ['../b.js', './a.js', './c.js', './d.js', './e.js']);
    assert.deepEqual([...codeImportSpecifiers("const x = require('./x');\nmodule.exports = x;\n")], ['./x']);
    assert.equal(codeImportSpecifiers('not javascript {{{'), null);
  });

  test('importSpecifiers and resolveSpecifier', () => {
    assert.deepEqual(importSpecifiers("import a from './a.js'; export * from \"../b.js\"; require('c');"), ['./a.js', '../b.js', 'c']);
    assert.equal(resolveSpecifier('lib/x/y.js', '../z.js?v=1'), 'lib/z.js');
    assert.equal(resolveSpecifier('lib/y.js', 'express'), null);
    assert.equal(resolveSpecifier('lib/y.js', '/lib/z.js'), null);
  });
});

describe('export stage checks: required root files', () => {
  for (const missing of ['LICENSE', 'CONTRIBUTING.md', 'README.md', 'package.json']) {
    test(`a stage without ${missing} refuses`, () => {
      const result = exportWith({ [missing]: null });
      assert.deepEqual(refusalKeys(result), [`required-file ${missing}`]);
    });
  }

  test('with all four at the root, it passes', () => {
    const result = exportWith({});
    assert.deepEqual(refusalKeys(result), []);
    for (const f of ['LICENSE', 'CONTRIBUTING.md', 'README.md', 'package.json']) assert.ok(result.shipped.includes(f), f);
  });
});

describe('export stage checks: fonts need the OFL text', () => {
  test('a .woff2 without OFL text refuses', () => {
    const result = exportWith({ 'public/fonts/face.woff2': WOFF2, 'public/fonts/README.md': 'Licensed under the SIL Open Font License.\n' });
    assert.deepEqual(refusalKeys(result), ['font-licence public/fonts/face.woff2']);
  });

  test('with the OFL text anywhere in the stage, under any name, it passes', () => {
    const result = exportWith({ 'public/fonts/face.woff2': WOFF2, 'public/fonts/licence-for-the-faces.txt': OFL });
    assert.deepEqual(refusalKeys(result), []);
  });

  test('isOflText reads the licence, not a mention of it', () => {
    assert.equal(isOflText(OFL), true);
    assert.equal(isOflText(OFL.replace(/\n/g, '\r\n  ')), true);
    assert.equal(isOflText('This font is under the SIL Open Font License, Version 1.1.'), false);
  });
});

describe('export stage checks: package.json files', () => {
  const pkg = files => JSON.stringify({ name: 'workshop', version: '0.0.0', files }) + '\n';

  test('a files entry naming a path the stage lacks refuses; dirs, globs and negations are read sensibly', () => {
    const result = exportWith({
      'package.json': pkg(['lib', './public/', 'lib/*.js', 'bin/cli.js', 'public/**/*.css', '!lib/a.js']),
      'public/app.js': 'x\n',
    });
    assert.deepEqual(refusalKeys(result), ['package-files bin/cli.js', 'package-files public/**/*.css']);
  });

  test('every files entry present passes', () => {
    const result = exportWith({ 'package.json': pkg(['lib/', 'public/**/*.css', 'README.md']), 'public/css/site.css': 'a{}\n' });
    assert.deepEqual(refusalKeys(result), []);
  });

  test('globToRegex', () => {
    assert.equal(globToRegex('lib/*.js').test('lib/a.js'), true);
    assert.equal(globToRegex('lib/*.js').test('lib/x/a.js'), false);
    assert.equal(globToRegex('public/**/*.css').test('public/site.css'), true);
    assert.equal(globToRegex('public/**/*.css').test('public/a/b/site.css'), true);
    assert.equal(globToRegex('docs/?.md').test('docs/ab.md'), false);
  });
});
