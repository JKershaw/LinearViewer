// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4752 (plan-62ae5ffb items 6-7): one rules engine (nickname, personal paths, denylisted ids and
// handles) over file contents, file names and arbitrary text, with named exceptions. Every planted
// literal is built at run time (tests/unit/helpers/export-workshop.js) so this source stays clean.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE_RULES_DATA, OFL, PLANTED, makeWorkshop, refusalKeys } from './helpers/export-workshop.js';
import { checkText, isBinary, parseRulesData } from '../../scripts/export/rules.mjs';
import { validateManifest } from '../../scripts/export/manifest.mjs';
import { ExportRefusal } from '../../scripts/export/refusal.mjs';
import { RULES_DATA_PATH } from '../../scripts/export/paths.mjs';

let shop;
afterEach(() => shop?.cleanup());

const why = 'A reason.';
const MANIFEST = {
  in: [
    { path: 'README.md', why },
    { path: 'lib/', why },
    { path: 'docs/', why },
    { path: 'data/', why: 'Tracked data ships here, so the engine must read it (secret-scan skips data/ by name).' },
    { path: 'tests/fixtures/', why: 'Fixtures ship here, so the engine must read them (secret-scan skips fixtures).' },
    { path: '.gitignore', why },
  ],
  out: [{ path: 'scripts/export/', why: 'The export tool and its rules data.' }],
};

function cleanShop(manifest = MANIFEST) {
  shop = makeWorkshop();
  shop.commitManifest(manifest);
  shop.commit({ 'README.md': '# Workshop\n', 'lib/a.js': 'export const a = 1;\n', '.gitignore': 'data/\n' });
  return shop;
}

/** Plants files, refreshes and commits the lock, and runs the export. */
function plantAndRun(files, manifest) {
  cleanShop(manifest);
  shop.commit(files, 'plant');
  shop.lockAll();
  return shop.run();
}

// rule -> the literal a test plants in contents, and a path named for it.
const WITNESSES = [
  { rule: 'nickname', literal: PLANTED.nickname, named: `docs/${PLANTED.nickname}-notes.md` },
  { rule: 'personal-path', literal: PLANTED.personalPath, named: `docs${PLANTED.personalPath}notes.md` },
  { rule: 'denylist', literal: PLANTED.id, named: `docs/${PLANTED.id}.md` },
];

describe('export rules: each rule refuses in every place a file can carry it', () => {
  for (const { rule, literal, named } of WITNESSES) {
    test(`${rule}: a tracked text file refuses`, () => {
      const result = plantAndRun({ 'lib/planted.js': `export const where = ${JSON.stringify(literal)};\n` });
      assert.deepEqual(refusalKeys(result), [`${rule} lib/planted.js`]);
      assert.ok(result.refusals.every(r => r instanceof ExportRefusal));
    });

    test(`${rule}: a file named for it refuses`, () => {
      const result = plantAndRun({ [named]: 'clean contents\n' });
      assert.deepEqual(refusalKeys(result), [`${rule} ${named}`]);
      assert.match(result.refusals[0].message, /file name/);
    });

    test(`${rule}: a tracked data/ folder refuses`, () => {
      const result = plantAndRun({ 'data/rows.txt': `row 1\nrow 2 ${literal} here\n` });
      assert.deepEqual(refusalKeys(result), [`${rule} data/rows.txt`]);
      assert.match(result.refusals[0].message, /line 2/);
    });

    test(`${rule}: a fixture JSON refuses`, () => {
      const result = plantAndRun({ 'tests/fixtures/issue.json': JSON.stringify({ title: 'x', body: `see ${literal}` }) + '\n' });
      assert.deepEqual(refusalKeys(result), [`${rule} tests/fixtures/issue.json`]);
    });
  }

  test('a denylisted handle refuses as well as an id', () => {
    const result = plantAndRun({ 'docs/team.md': `Ping ${PLANTED.handle} on review.\n` });
    assert.deepEqual(refusalKeys(result), ['denylist docs/team.md']);
  });

  test('a clean tree with the rules data out passes the engine and stages', () => {
    const result = plantAndRun({ 'docs/guide.md': '# Guide\nPaths like /Users/<name>/ are placeholders.\n' });
    assert.deepEqual(refusalKeys(result), []);
    assert.ok(result.stageDir);
  });
});

describe('export rules: exceptions', () => {
  const withExceptions = exceptions => ({ ...MANIFEST, exceptions });

  test('the same literal in a second file refuses though an exception covers the first', () => {
    const result = plantAndRun(
      { 'lib/one.js': `// ${PLANTED.nickname}\n`, 'lib/two.js': `// ${PLANTED.nickname}\n` },
      withExceptions([{ path: 'lib/one.js', rule: 'nickname', literal: PLANTED.nickname, why: 'A deliberate test input.' }]),
    );
    assert.deepEqual(refusalKeys(result), ['nickname lib/two.js']);
  });

  test('an exception excuses only its rule and literal: another hit in the same file still refuses', () => {
    const result = plantAndRun(
      { 'lib/one.js': `// ${PLANTED.nickname} ${PLANTED.id}\n` },
      withExceptions([{ path: 'lib/one.js', rule: 'nickname', literal: PLANTED.nickname, why: 'A deliberate test input.' }]),
    );
    assert.deepEqual(refusalKeys(result), ['denylist lib/one.js']);
  });

  test('an exception no file needs refuses as unused', () => {
    const result = plantAndRun(
      { 'lib/one.js': '// clean\n' },
      withExceptions([{ path: 'lib/one.js', rule: 'nickname', literal: PLANTED.nickname, why: 'Was needed once.' }]),
    );
    assert.deepEqual(refusalKeys(result), ['unused-exception lib/one.js']);
  });

  test('exception shape: all four fields, a one-line why, a known rule, one file, no duplicates', () => {
    const ok = { path: 'lib/one.js', rule: 'nickname', literal: 'x', why: 'w' };
    const bad = [
      { path: 'lib/a.js', rule: 'nickname', literal: 'x' },
      { path: 'lib/b.js', rule: 'nickname', literal: 'x', why: '' },
      { path: 'lib/c.js', rule: 'nickname', literal: '', why: 'w' },
      { path: 'lib/d.js', rule: 'no-such-rule', literal: 'x', why: 'w' },
      { path: 'lib/', rule: 'nickname', literal: 'x', why: 'w' },
      { path: 'lib/e.js', rule: 'nickname', literal: 'x', why: 'two\nlines' },
      { path: 'lib/f.js', rule: 'nickname', literal: 'x', why: 'w', extra: 1 },
      ok,
    ];
    const got = validateManifest({ in: [], out: [], exceptions: [...bad, ok] }).map(r => `${r.rule} ${r.path}`).sort();
    assert.deepEqual(got, ['lib/', 'lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js', 'lib/e.js', 'lib/f.js', 'lib/one.js'].map(p => `manifest ${p}`));
    assert.deepEqual(validateManifest({ in: [], out: [], exceptions: [ok] }), []);
  });
});

describe('export rules: the rules data file', () => {
  test('the rules data file in the stage refuses', () => {
    const result = plantAndRun({}, {
      ...MANIFEST,
      in: [...MANIFEST.in, { path: RULES_DATA_PATH, why: 'Planted: the rules data shipped by mistake.' }],
      out: [{ path: 'scripts/export/manifest.json', why }, { path: 'scripts/export/in.lock', why }],
    });
    assert.ok(refusalKeys(result).includes(`rules-data ${RULES_DATA_PATH}`), refusalKeys(result).join('\n'));
  });

  test('a copy of the rules data file under another name refuses', () => {
    cleanShop();
    shop.commit({ 'lib/copy.json': JSON.stringify(FIXTURE_RULES_DATA, null, 2) + '\n' });
    shop.lockAll();
    const result = shop.run();
    assert.ok(refusalKeys(result).includes('rules-data lib/copy.json'), refusalKeys(result).join('\n'));
  });

  test('a source commit without the rules data file refuses before anything is staged', () => {
    cleanShop();
    shop.commit({ [RULES_DATA_PATH]: null }, 'drop the rules data');
    const result = shop.run();
    assert.deepEqual(refusalKeys(result), [`rules-data ${RULES_DATA_PATH}`]);
    assert.equal(result.stageDir, null);
  });

  test('parseRulesData: nicknames must be non-empty; unknown keys, padded or empty entries refuse', () => {
    assert.deepEqual(parseRulesData(JSON.stringify(FIXTURE_RULES_DATA)).refusals, []);
    for (const bad of ['{', '[]', '{"nicknames":[],"denylist":[]}', '{"nicknames":["a"]}', '{"nicknames":[" a"],"denylist":[]}', '{"nicknames":["a"],"denylist":[""]}', '{"nicknames":["a"],"denylist":[],"extra":1}']) {
      const { data, refusals } = parseRulesData(bad);
      assert.equal(data, null, bad);
      assert.ok(refusals.length && refusals.every(r => r.rule === 'rules-data' && r.path === RULES_DATA_PATH), bad);
    }
  });
});

describe('export rules: binaries', () => {
  test('a binary holding a planted literal is not read as text', () => {
    const bytes = Buffer.concat([Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]), Buffer.from(` ${PLANTED.nickname} ${PLANTED.id} `)]);
    // The OFL text rides along so the font check (stage-checks.mjs) has nothing to say.
    const result = plantAndRun({ 'lib/font.woff2': bytes, 'lib/blob.bin': bytes, 'lib/OFL.txt': OFL });
    assert.deepEqual(refusalKeys(result), []);
    assert.ok(result.shipped.includes('lib/font.woff2') && result.shipped.includes('lib/blob.bin'));
  });

  test('isBinary: a binary extension or a NUL byte; text otherwise', () => {
    assert.equal(isBinary('a.woff2', Buffer.from('plain')), true);
    assert.equal(isBinary('a.dat', Buffer.from([0x61, 0x00])), true);
    assert.equal(isBinary('a.md', Buffer.from('plain text')), false);
  });
});

describe('export rules: arbitrary text (the surface P4 runs on commit messages and tags)', () => {
  const keys = refusals => refusals.map(r => `${r.rule} ${r.path}`);

  test('the nickname refuses case-insensitively, inside a handle or a domain', () => {
    const n = PLANTED.nickname;
    for (const text of [n, `${n}AI`, `${n.toLowerCase()}.com`, n.toUpperCase(), `by ${n}AI.`]) {
      assert.deepEqual(keys(checkText(text, FIXTURE_RULES_DATA, 'commit')), ['nickname commit'], text);
    }
    assert.equal(checkText(`${n}AI ships`, FIXTURE_RULES_DATA)[0].message.includes(`"${n}AI"`), true);
  });

  test('a personal path refuses in each of its forms; placeholders pass', () => {
    const name = 'plantedname';
    const forms = [`/${'Users'}/${name}/x`, `/${'home'}/${name}/x`, `C:\\${'Users'}\\${name}\\x`, `C:\\\\${'Users'}\\\\${name}\\\\x`, `c:/${'Users'}/${name}/x`];
    for (const text of forms) assert.deepEqual(keys(checkText(text, FIXTURE_RULES_DATA, 'tag')), ['personal-path tag'], text);
    for (const text of ['/Users/<name>/', '/home/$USER/', '/home/{user}/', 'C:\\Users\\<name>\\', '~/projects/']) {
      assert.deepEqual(checkText(text, FIXTURE_RULES_DATA), [], text);
    }
  });

  test('a denylisted id or handle refuses as a whole token only', () => {
    assert.deepEqual(keys(checkText(`id ${PLANTED.id}`, FIXTURE_RULES_DATA)), ['denylist text']);
    assert.deepEqual(keys(checkText(`cc ${PLANTED.handle.toUpperCase()}`, FIXTURE_RULES_DATA)), ['denylist text']);
    assert.deepEqual(checkText(`${PLANTED.id}9`, FIXTURE_RULES_DATA), []);
  });

  test('clean text passes', () => {
    assert.deepEqual(checkText('LIN-4752: export staging core', FIXTURE_RULES_DATA), []);
  });
});
