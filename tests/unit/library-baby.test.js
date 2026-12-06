// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Library's three layout conventions and the Baby (John, 30 November 2026):
 * a captioned figure, a pull quote and a ```baby emulator figure, each built
 * by the renderer from markdown, with the one emulator script pinned by hash.
 *
 * Hermetic: the real docs tree, a temporary fixture tree, and a loopback
 * server only.
 *
 * Run with: node --test tests/unit/library-baby.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadLibrary, DEFAULT_DOCS_ROOT, FIGURE_TYPES } from '../../lib/library.js';
import { createLibraryRouter, LIBRARY_CSP } from '../../routes/library.js';
import { runBaby, BABY_SCRIPT, babyScriptHash, readBabyProgram } from '../../lib/library-baby.js';

const catalog = loadLibrary(DEFAULT_DOCS_ROOT);
const PROGRAM = join(DEFAULT_DOCS_ROOT, 'papers', 'harbour', 'figures', 'fantastically-busy', 'life-on-the-baby.json');

describe('the Baby emulator', () => {
  test('runs the essay\'s program to its stop: 2,854 instructions, halting at line 18', () => {
    const program = JSON.parse(readFileSync(PROGRAM, 'utf8'));
    const end = runBaby(program.store);
    assert.equal(end.instructions, 2854);
    assert.equal(end.ci, 18);
  });

  test('the drawing follows the essay\'s rule: each row is the one below it XOR its left neighbour', () => {
    // Lines 26 up to 19 hold the triangle, read from the bottom; bit 0 is shown
    // leftmost, so a cell's left-hand neighbour is the next lower bit.
    const end = runBaby(JSON.parse(readFileSync(PROGRAM, 'utf8')).store);
    const rows = [];
    for (let line = 26; line >= 19; line--) rows.push(end.store[line] >>> 0);
    assert.notEqual(rows[0], 0, 'the first row has its seed');
    for (let k = 1; k < rows.length; k++) {
      assert.equal(rows[k], (rows[k - 1] ^ (rows[k - 1] << 1)) >>> 0, `row ${k}`);
    }
  });

  test('a program that never stops throws instead of hanging', () => {
    const loop = new Array(32).fill(0); // every line JMP 0: CI = store[0] = 0, forever
    assert.throws(() => runBaby(loop), /did not stop/);
  });

  test('the page script embeds the same runBaby the server runs', () => {
    assert.ok(BABY_SCRIPT.includes(runBaby.toString()));
    assert.ok(!/<\/?script/i.test(BABY_SCRIPT), 'no script markup inside the script body');
  });
});

describe('the essay renders its conventions', () => {
  const doc = catalog.docForSlug('fantastically-busy');

  test('captioned figures, pull quotes and the Baby figure are present, and raw HTML is not', () => {
    assert.match(doc.html, /<figure class="library-figure"><img src="\/library\/figures\/fantastically-busy\/[\w-]+\.(svg|webp)"[^>]*><figcaption>/);
    assert.match(doc.html, /<figure class="library-pull"><blockquote><p>The hand weavers paid for the power loom\.<\/p><\/blockquote><\/figure>/);
    assert.match(doc.html, /<figure class="library-pull"><blockquote><p>[^<]*<\/p><\/blockquote><figcaption>Alan Turing, 1950<\/figcaption><\/figure>/);
    assert.match(doc.html, /<figure class="library-baby" data-store="(\d+,){31}\d+" data-highlight="19,26">/);
    assert.equal((doc.html.match(/<figure class="library-baby"/g) || []).length, 1);
    assert.ok(!doc.html.includes('[!PULL]'), 'the pull marker never shows');
    assert.ok(!/<script/i.test(doc.html), 'the script is the page\'s, never the document body\'s');
    assert.equal(doc.usesBaby, true);
  });

  test('every figure the essay names is served', () => {
    for (const m of doc.html.matchAll(/src="\/library\/figures\/([^"]+)"/g)) {
      assert.ok(catalog.figureFor(decodeURIComponent(m[1])), m[1]);
    }
    assert.equal(doc.figureCount, (doc.html.match(/<img\b/g) || []).length);
    assert.ok(doc.figureCount >= 10, 'photographs and charts');
  });

  test('no other document uses the Baby', () => {
    assert.deepEqual(catalog.docs.filter(d => d.usesBaby).map(d => d.slug), ['fantastically-busy']);
  });
});

describe('the conventions on a fixture tree', () => {
  let root;
  let fixture;
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'library-baby-'));
    const papers = join(root, 'papers', 'harbour');
    mkdirSync(join(papers, 'figures', 'demo'), { recursive: true });
    writeFileSync(join(papers, 'figures', 'demo', 'program.json'), readFileSync(PROGRAM));
    writeFileSync(join(papers, 'figures', 'demo', 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(root, 'outside.json'), readFileSync(PROGRAM));
    writeFileSync(join(papers, 'demo.md'), [
      '---', 'title: Demo', 'kind: essay', 'date: 2026-11-30', '---', '', '# Demo', '',
      'An opening paragraph long enough to be the summary of this small fixture document, as essays need.', '',
      '![A chart](figures/demo/chart.svg)', 'A caption with <b>raw</b> HTML and [a link](https://example.org).', '',
      '![Alone](figures/demo/chart.svg)', '',
      '> [!PULL]', '> Said <script>alert(1)</script> plainly.', '>', '> — Someone, 2026', '',
      '> An ordinary quote.', '',
      '```baby', 'demo/program.json', 'The *caption*.', '```', '',
      '```baby', '../../outside.json', 'Escapes the figures root.', '```', '',
      '```js', 'const x = 1;', '```', '',
    ].join('\n'));
    fixture = loadLibrary(root).docForSlug('demo');
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test('an image with a caption line becomes a figure; a lone image stays a paragraph', () => {
    assert.match(fixture.html, /<figure class="library-figure"><img src="\/library\/figures\/demo\/chart\.svg" alt="A chart"><figcaption>A caption with &lt;b&gt;raw&lt;\/b&gt; HTML and <a href="https:\/\/example\.org">a link<\/a>\.<\/figcaption><\/figure>/);
    assert.match(fixture.html, /<p><img src="\/library\/figures\/demo\/chart\.svg" alt="Alone"><\/p>/);
  });

  test('a pull quote keeps raw HTML escaped; an ordinary blockquote is unchanged', () => {
    assert.match(fixture.html, /<figure class="library-pull"><blockquote><p>Said &lt;script&gt;alert\(1\)&lt;\/script&gt; plainly\.<\/p><\/blockquote><figcaption>Someone, 2026<\/figcaption><\/figure>/);
    assert.match(fixture.html, /<blockquote>\n<p>An ordinary quote\.<\/p>\n<\/blockquote>/);
  });

  test('a baby block inside the figures root becomes the emulator; one outside it stays code', () => {
    assert.equal((fixture.html.match(/<figure class="library-baby"/g) || []).length, 1);
    assert.match(fixture.html, /<figcaption>The <em>caption<\/em>\.<\/figcaption><\/figure>/);
    assert.match(fixture.html, /<pre><code class="language-baby">\.\.\/\.\.\/outside\.json/);
    assert.match(fixture.html, /<pre><code class="language-js">const x = 1;/);
    assert.equal(readBabyProgram(join(root, 'papers', 'harbour', 'figures'), '../../outside.json'), null);
  });
});

describe('the Baby on the served page', () => {
  let server;
  let base;
  before(async () => {
    const app = express();
    app.use(createLibraryRouter({ docsRoot: DEFAULT_DOCS_ROOT }));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise(resolve => server.close(resolve)));

  test('the essay page carries the emulator once, and its hash is in the CSP', async () => {
    const res = await fetch(`${base}/library/fantastically-busy`);
    const html = await res.text();
    assert.equal(html.split(`<script>${BABY_SCRIPT}</script>`).length - 1, 1);
    assert.ok(res.headers.get('content-security-policy').includes(`'${babyScriptHash()}'`));
    assert.ok(LIBRARY_CSP.includes(`'${babyScriptHash()}'`));
  });

  test('a page without a Baby figure carries no emulator', async () => {
    const other = catalog.docs.find(d => !d.usesBaby && d.kind === 'paper');
    const html = await (await fetch(`${base}/library/${other.slug}`)).text();
    assert.ok(!html.includes(BABY_SCRIPT));
  });

  test('a WebP figure is served as image/webp under the figure CSP', async () => {
    assert.equal(FIGURE_TYPES['.webp'], 'image/webp');
    const res = await fetch(`${base}/library/figures/fantastically-busy/baby.webp`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  });
});
