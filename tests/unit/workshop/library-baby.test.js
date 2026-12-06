// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Baby in the real essay (moved from tests/unit/library-baby.test.js by LIN-4762, LIN-4608 P2).
 *
 * The subject is private material: the essay "fantastically-busy", its program (`life-on-the-baby.json`) and its
 * figures, which the public tree does not ship (plan-c5bab815 decision 1). The renderer's conventions and the
 * emulator are tested on fixtures in tests/unit/library-baby.test.js, which ships.
 *
 * Hermetic: the real docs tree and a loopback server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/library-baby.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadLibrary, DEFAULT_DOCS_ROOT, FIGURE_TYPES } from '../../../lib/library.js';
import { createLibraryRouter, LIBRARY_CSP } from '../../../routes/library.js';
import { runBaby, BABY_SCRIPT, babyScriptHash } from '../../../lib/library-baby.js';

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

  test('a WebP figure is served as image/webp under the figure CSP', async () => {
    assert.equal(FIGURE_TYPES['.webp'], 'image/webp');
    const res = await fetch(`${base}/library/figures/fantastically-busy/baby.webp`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  });
});
