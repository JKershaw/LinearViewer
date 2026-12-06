// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Library's three layout conventions and the Baby (John, 30 November 2026):
 * a captioned figure, a pull quote and a ```baby emulator figure, each built
 * by the renderer from markdown, with the one emulator script pinned by hash.
 *
 * Runs on fixtures (LIN-4762): a small program written here, a temporary tree, and the fixture docs root
 * `tests/fixtures/library-docs/`, whose essay carries a Baby figure. The real essay and its program are private
 * material; their tests are in tests/unit/workshop/library-baby.test.js.
 *
 * Hermetic: fixture trees and a loopback server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/library-baby.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadLibrary, FIGURE_TYPES } from '../../lib/library.js';
import { createLibraryRouter, LIBRARY_CSP } from '../../routes/library.js';
import { runBaby, BABY_SCRIPT, babyScriptHash, readBabyProgram } from '../../lib/library-baby.js';

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/library-docs', import.meta.url));
const catalog = loadLibrary(FIXTURE_ROOT);
// The fixture essay's program: LDN 20, STO 21, STP, with 5 on line 20 (tests/fixtures/library-docs).
const PROGRAM = join(FIXTURE_ROOT, 'papers', 'harbour', 'figures', 'fixture', 'program.json');

describe('the Baby emulator', () => {
  test('runs a program to its stop and reports the store, the stopping line and the count', () => {
    const end = runBaby(JSON.parse(readFileSync(PROGRAM, 'utf8')).store);
    assert.equal(end.instructions, 3);
    assert.equal(end.ci, 3);
    assert.equal(end.store[21], (-5) >>> 0, 'line 21 holds -5, stored from the accumulator');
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
    app.use(createLibraryRouter({ docsRoot: FIXTURE_ROOT }));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise(resolve => server.close(resolve)));

  test('a page with a Baby figure carries the emulator once, and its hash is in the CSP', async () => {
    assert.deepEqual(catalog.docs.filter(d => d.usesBaby).map(d => d.slug), ['fixture-essay']);
    const res = await fetch(`${base}/library/fixture-essay`);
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

  test('a WebP figure on the fixture root is served as image/webp under the figure CSP', async () => {
    assert.equal(FIGURE_TYPES['.webp'], 'image/webp');
    const res = await fetch(`${base}/library/figures/fixture/photo.webp`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  });
});
