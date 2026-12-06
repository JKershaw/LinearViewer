// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1651: Harbour's release carries the licence John chose, AGPL-3.0-or-later,
 * copyright John Kershaw (decisions a19fd062, 24ec59ad), with contributions in
 * under the same licence with a DCO sign-off and no CLA (decision aca1eb7d).
 *
 * Hermetic: reads the file system and package-lock.json only (no git, no network).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/licence.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SPDX_ID,
  EXCLUDED_PREFIXES,
  coveredFiles,
  hasSpdxHeader,
  addSpdxHeader,
  isCoveredPath,
} from '../../scripts/codemods/add-spdx-header.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const readIfThere = (rel) => (existsSync(join(ROOT, rel)) ? read(rel) : '');

describe('LICENSE and package.json name AGPL-3.0-or-later', () => {
  test('LICENSE is the full AGPL-3.0 text', () => {
    const text = readIfThere('LICENSE');
    assert.match(text, /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007/);
    assert.match(text, /13\. Remote Network Interaction; Use with the GNU General Public License\./);
    assert.match(text, /How to Apply These Terms to Your New Programs/);
    assert.match(text, /<https:\/\/www\.gnu\.org\/licenses\/>\.\s*$/);
    // The markers above miss a deleted section; the hash pins gnu.org's
    // agpl-3.0.txt byte for byte.
    assert.equal(
      createHash('sha256').update(readFileSync(join(ROOT, 'LICENSE'))).digest('hex'),
      '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0',
    );
  });

  test('package.json and the lockfile root carry the SPDX licence', () => {
    assert.equal(SPDX_ID, 'AGPL-3.0-or-later');
    assert.equal(JSON.parse(read('package.json')).license, SPDX_ID);
    assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, SPDX_ID);
  });
});

describe('README carries the licence notice', () => {
  test('no "All rights reserved"; the copyright line, AGPL section 13, and links', () => {
    const readme = read('README.md');
    assert.doesNotMatch(readme, /all rights reserved/i);
    assert.match(readme, /Copyright \(C\) 2026 John Kershaw/);
    assert.match(readme, /GNU Affero General Public License/);
    assert.match(readme, /network service[^.]*source code/);
    assert.match(readme, /\]\(LICENSE\)/);
    assert.match(readme, /\]\(CONTRIBUTING\.md\)/);
    assert.match(readme, /\]\(public\/fonts\/OFL\.txt\)/);
  });
});

describe('every first-party source file carries the SPDX line', () => {
  test('each excluded prefix gives its reason', () => {
    for (const [prefix, reason] of EXCLUDED_PREFIXES) {
      assert.ok(prefix && !prefix.endsWith('/'), `bad prefix ${prefix}`);
      assert.ok(reason && reason.length > 10, `${prefix} needs a reason`);
    }
    // Pinned so that dropping shipping code from the guard has to edit this test too.
    assert.deepEqual(
      EXCLUDED_PREFIXES.map(([p]) => p),
      ['.git', 'docs', 'experiments', 'scripts/eval/fixtures', 'data', 'test-results', 'playwright-report'],
    );
  });

  test('the walk skips dot-directories such as .claude/worktrees', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'licence-walk-'));
    try {
      for (const f of ['lib/a.js', '.claude/worktrees/x/lib/b.js']) {
        mkdirSync(dirname(join(tmp, f)), { recursive: true });
        writeFileSync(join(tmp, f), '');
      }
      assert.deepEqual(coveredFiles(tmp), ['lib/a.js']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the walk reaches the code that ships', () => {
    const files = new Set(coveredFiles());
    for (const f of ['server.js', 'lib/tree.js', 'public/style.css', 'scripts/env-check.sh', 'tests/unit/licence.test.js']) {
      assert.ok(files.has(f), `${f} should be covered`);
    }
    for (const f of files) {
      assert.ok(!/(^|\/)node_modules\//.test(f) && !/^(docs|experiments)\//.test(f), `${f} should be excluded`);
    }
  });

  // decision-331202b0: an untagged file warns here rather than failing, because work lands on main
  // faster than a hand-run codemod can keep up. The public tree still gets the tag: the export tags
  // every covered file it stages (tests/unit/export-staging.test.js, 'the licence tag').
  test('a covered file without the header is reported, not failed, and the export can tag it', () => {
    const missing = coveredFiles().filter((f) => !hasSpdxHeader(read(f)));
    if (missing.length) {
      console.warn(
        `licence: ${missing.length} covered file(s) lack the SPDX line; the export adds it, and ` +
        `node scripts/codemods/add-spdx-header.mjs adds it at source:\n  ${missing.join('\n  ')}`,
      );
    }
    for (const f of missing) {
      assert.ok(hasSpdxHeader(addSpdxHeader(read(f), extname(f))), `${f}: the codemod cannot tag it`);
    }
  });

  test('isCoveredPath is the rule the walk applies', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'licence-rule-'));
    const files = [
      'lib/a.js', 'public/s.css', 'bin/x.sh', 'a.cjs', '.eslintrc.js', 'README.md', 'lib/data.json',
      'docs/x.js', 'experiments/y.mjs', 'scripts/eval/fixtures/z.js', 'lib/node_modules/q/i.js',
      '.github/w.js', 'lib/.cache/c.js', 'scripts/evaluate.js',
    ];
    try {
      for (const f of files) {
        mkdirSync(dirname(join(tmp, f)), { recursive: true });
        writeFileSync(join(tmp, f), '');
      }
      const walked = coveredFiles(tmp);
      assert.deepEqual(walked, ['.eslintrc.js', 'a.cjs', 'bin/x.sh', 'lib/a.js', 'public/s.css', 'scripts/evaluate.js']);
      assert.deepEqual(files.filter(isCoveredPath).sort(), walked);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the header check and codemod: line 1, or line 2 under a shebang, idempotent', () => {
    const tag = `SPDX-License-Identifier: ${SPDX_ID}`;
    assert.equal(addSpdxHeader('const a = 1;\n', '.js'), `// ${tag}\nconst a = 1;\n`);
    assert.equal(addSpdxHeader('a { b: c; }\n', '.css'), `/* ${tag} */\na { b: c; }\n`);
    assert.equal(addSpdxHeader('#!/bin/bash\necho hi\n', '.sh'), `#!/bin/bash\n# ${tag}\necho hi\n`);
    assert.equal(addSpdxHeader('#!/usr/bin/env node\n', '.mjs'), `#!/usr/bin/env node\n// ${tag}\n`);
    const once = addSpdxHeader('#!/usr/bin/env node\nx();\n', '.mjs');
    assert.equal(addSpdxHeader(once, '.mjs'), once);
    assert.equal(hasSpdxHeader('const a = 1;\n'), false);
    assert.equal(hasSpdxHeader(`const a = 1;\n// ${tag}\n`), false, 'line 2 counts only under a shebang');
    assert.equal(hasSpdxHeader(`#!/usr/bin/env node\nx();\n// ${tag}\n`), false);
  });

  test('the header avoids the words the vendor-banner check reads as third-party', () => {
    // tests/unit/vendor-assets.test.js flags these in the head of any public/*.js.
    for (const ext of ['.js', '.css']) {
      assert.doesNotMatch(addSpdxHeader('', ext), /@license|Copyright|Released under/);
    }
  });
});

describe('CONTRIBUTING.md', () => {
  test('inbound=outbound AGPL, DCO 1.1 verbatim, sign-off, no CLA', () => {
    const text = readIfThere('CONTRIBUTING.md');
    assert.match(text, /inbound = outbound/i);
    assert.match(text, /AGPL-3\.0-or-later/);
    assert.match(text, /Developer Certificate of Origin\nVersion 1\.1/);
    assert.match(text, /\(d\) I understand and agree that this project and the contribution\n {4}are public/);
    assert.match(text, /git commit -s/);
    assert.match(text, /Signed-off-by:/);
    // "CLA" appears only to say there is none.
    const claMentions = text.match(/[^.\n]*\bCLA\b[^.\n]*/g) || [];
    assert.ok(claMentions.length > 0 && claMentions.every((s) => /\bno contributor licence agreement \(CLA\)/i.test(s)), claMentions.join(' | '));
    assert.doesNotMatch(text, /copyright assignment is required|assign (your )?copyright to/i);
  });

  test('names the public repo, not the private working one', () => {
    const text = readIfThere('CONTRIBUTING.md');
    assert.match(text, /JKershaw\/Harbour/);
    assert.doesNotMatch(text, /LinearViewer/i);
  });
});

describe('the self-hosted fonts ship with their OFL licence', () => {
  // Basename prefix -> the family name as its upstream OFL copyright line spells it.
  const FAMILY = {
    'inter': 'Inter Project',
    'jetbrains-mono': 'JetBrains Mono',
    'ibm-plex-mono': 'IBM Corp.',
    'libre-caslon-display': 'Libre Caslon Display',
    'spectral': 'Spectral Project',
  };
  const familyOf = (f) => f.replace(/\.woff2$/, '').replace(/-\d{3}(-italic)?$/, '');

  test('public/fonts/OFL.txt holds the OFL-1.1 text and a notice for every family present', () => {
    const ofl = readIfThere('public/fonts/OFL.txt');
    assert.match(ofl, /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/);
    assert.match(ofl, /5\) The Font Software, modified or unmodified, in part or in whole,\nmust be distributed entirely under this license/);
    const families = [...new Set(readdirSync(join(ROOT, 'public/fonts')).filter((f) => f.endsWith('.woff2')).map(familyOf))];
    assert.ok(families.length >= 5);
    for (const fam of families) {
      assert.ok(FAMILY[fam], `new font family "${fam}": add its upstream copyright line to public/fonts/OFL.txt and here`);
      assert.match(ofl, new RegExp(`^Copyright .*${FAMILY[fam].replace(/\./g, '\\.')}`, 'm'), `OFL.txt lacks ${fam}'s copyright notice`);
      assert.ok(ofl.includes(`(${fam}-*.woff2)`), `OFL.txt does not name ${fam}'s files`);
    }
  });

  // IBM reserves the font name "Plex", and OFL-1.1 section 3 bars a modified version from using
  // it. So the Plex files are IBM's own Latin1 split files, byte for byte (IBM/plex,
  // packages/plex-mono/fonts/split/woff2/IBMPlexMono-{Regular,Medium}-Latin1.woff2), never a
  // subset made here (question-57f84638, LIN-1651). To change them, take IBM's published file again.
  test('the IBM Plex Mono files are IBM\'s unmodified Latin1 splits', () => {
    const IBM_PUBLISHED = {
      'ibm-plex-mono-400.woff2': 'e8993d946649b9d01abb1ed06d574b19d8ea3e66b5c3948602db335c44c18e56',
      'ibm-plex-mono-500.woff2': '41201b658a328b9d00368215c2f1102770f80b15952ab82631e4006255e6365d',
    };
    const plex = readdirSync(join(ROOT, 'public/fonts')).filter((f) => f.startsWith('ibm-plex-mono-')).sort();
    assert.deepEqual(plex, Object.keys(IBM_PUBLISHED));
    for (const [f, sha] of Object.entries(IBM_PUBLISHED)) {
      assert.equal(createHash('sha256').update(readFileSync(join(ROOT, 'public/fonts', f))).digest('hex'), sha, `${f} is not IBM's published file`);
    }
    assert.match(readIfThere('public/fonts/OFL.txt'), /IBM's own Latin1 split files, unmodified/);
  });
});

describe('production dependency licences stay inside the allow-list', () => {
  const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', '(MPL-2.0 OR Apache-2.0)']);
  // Lockfile v3 records each package's `license`; dev-only entries carry `dev: true`.
  const disallowed = (packages) => Object.entries(packages)
    .filter(([path, entry]) => path !== '' && !entry.dev && !entry.link)
    .filter(([, entry]) => !ALLOWED.has(entry.license))
    .map(([path, entry]) => `${path}: ${entry.license ?? '(no licence)'}`);

  test('the checker rejects a GPL-only and an unlicensed entry, and skips dev-only ones', () => {
    const made = {
      '': { name: 'harbour' },
      'node_modules/ok': { license: 'MIT' },
      'node_modules/gpl': { license: 'GPL-3.0-only' },
      'node_modules/none': {},
      'node_modules/devtool': { license: 'GPL-3.0-only', dev: true },
    };
    assert.deepEqual(disallowed(made), ['node_modules/gpl: GPL-3.0-only', 'node_modules/none: (no licence)']);
  });

  test('every production entry in package-lock.json is allowed', () => {
    const lock = JSON.parse(read('package-lock.json'));
    assert.equal(lock.lockfileVersion, 3);
    assert.deepEqual(disallowed(lock.packages), []);
  });
});

describe('release text stays clear of the private brand', () => {
  // LIN-4754: the nickname terms are read from the export's rules data file, never spelled here, so
  // this test can ship in the public tree without publishing what it guards against. The data file
  // and the manifest are workshop-only (both `out` in scripts/export/manifest.json): in the workshop
  // the manifest is there, so the data file must be too, and the check runs; in the public tree
  // neither ships, and the export's nickname rule has already read these files before the release.
  const RULES_DATA = 'scripts/export/denylist.json';
  const inWorkshop = existsSync(join(ROOT, 'scripts/export/manifest.json'));
  const nicknameTerms = () => JSON.parse(read(RULES_DATA)).nicknames.map((t) => t.toLowerCase());
  const nicknameHits = (text, terms) => terms.filter((t) => text.toLowerCase().includes(t));
  const releaseTexts = () => {
    const readme = read('README.md');
    const notice = readme.slice(readme.indexOf('## License'));
    return [['LICENSE', readIfThere('LICENSE')], ['CONTRIBUTING.md', readIfThere('CONTRIBUTING.md')], ['public/fonts/OFL.txt', readIfThere('public/fonts/OFL.txt')], ['README notice', notice]];
  };

  test('in the workshop the nickname terms come from the rules data file, and it names at least one', { skip: !inWorkshop && 'public tree: the export checked these files' }, () => {
    assert.ok(existsSync(join(ROOT, RULES_DATA)), `${RULES_DATA} is missing; the nickname check has no terms`);
    const terms = nicknameTerms();
    assert.ok(terms.length >= 1 && terms.every((t) => typeof t === 'string' && t.length > 0), 'at least one non-empty nickname term');
  });

  test('the check finds a term in any case, inside a longer token', { skip: !inWorkshop && 'public tree: the export checked these files' }, () => {
    const [term] = nicknameTerms();
    assert.deepEqual(nicknameHits(`Signed-off-by: ${term.toUpperCase()}AI <x@${term}.example>`, [term]), [term]);
    assert.deepEqual(nicknameHits('Copyright (C) 2026 John Kershaw', [term]), []);
  });

  test('no nickname term in the licence files or the README notice', { skip: !inWorkshop && 'public tree: the export checked these files' }, () => {
    const terms = nicknameTerms();
    for (const [name, text] of releaseTexts()) {
      assert.deepEqual(nicknameHits(text, terms), [], name);
    }
  });
});
