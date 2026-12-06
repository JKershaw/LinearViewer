// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3344 — lib/library.js catalog + routes/library.js (Part A of LIN-3342).
 *
 * Runs on the fixture docs root, `tests/fixtures/library-docs/` (LIN-4762, plan-c5bab815 decision 3): a paper, an
 * essay with a Baby figure, an off-shelf check, a listed document, an archive edition and the hostile security
 * fixture. The catalog, shelf, search, Start-here, route and crawler logic is tested here without the real papers,
 * which the public tree does not ship. The exhaustive witnesses over every real document (each resolves metadata and
 * serves a page and its verbatim `.md`) live with the real shelf, in tests/unit/workshop/library.test.js.
 *
 * Hermetic: reads the fixture tree, a temporary empty docs root and a loopback test server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/library.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadLibrary, GITHUB_BASE, GITHUB_TREE_BASE } from '../../lib/library.js';
import { renderLibraryIndex } from '../../lib/render-library.js';
import { createLibraryRouter, escapeXml, sitemapEntries } from '../../routes/library.js';
import { LISTED_DOCS, START_HERE } from '../../lib/library-metadata.js';
import { themeSvg, THEME_MARKER, DARK_PALETTE, LIGHT_ONLY } from '../../scripts/lib/figure-theme.mjs';
import { readSheets, declOf } from '../helpers/css-rules.js';

const docsRoot = fileURLToPath(new URL('../fixtures/library-docs', import.meta.url));
const papersDir = join(docsRoot, 'papers', 'harbour');
const catalog = loadLibrary(docsRoot);

const papersOnDisk = readdirSync(papersDir).filter(f => f.endsWith('.md'));


let server;
let base;

before(async () => {
  const app = express();
  app.use(createLibraryRouter({ docsRoot }));
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise(resolve => server.close(resolve)));

async function get(path) {
  const res = await fetch(`${base}${path}`, { redirect: 'manual' });
  return res;
}

// LIN-4762: the catalog's logic on the fixture docs root. Names here are the fixture's own; the real shelf's tests,
// under their original names, are in tests/unit/workshop/library.test.js.
describe('library catalog on the fixture docs root', () => {
  test('one catalog entry per paper on disk plus the listed docs that exist in the root', () => {
    const listedHere = LISTED_DOCS.filter(d => existsSync(join(docsRoot, d.path)));
    assert.ok(listedHere.length > 0 && listedHere.length < LISTED_DOCS.length, 'the fixture holds some listed docs, not all');
    assert.equal(catalog.docs.length, papersOnDisk.length + listedHere.length);
    assert.deepEqual(catalog.listed.map(d => d.slug), listedHere.map(d => `doc/${d.path.replace(/\.md$/, '').split('/').pop()}`));
  });

  test('the shelves come from each document\'s own front-matter kind: an off-shelf kind is served, not shelved', () => {
    assert.deepEqual(catalog.essays.map(d => d.slug), ['fixture-essay']);
    assert.deepEqual(catalog.papers.map(d => d.slug), ['writing-length', 'hostile'], 'a paper with no kind is a paper; newest first');
    const check = catalog.docForSlug('fixture-check');
    assert.equal(check.docKind, 'check');
    assert.ok(![...catalog.essays, ...catalog.papers, ...catalog.listed].includes(check), 'the check is on no shelf');
  });

  test('a document takes its title, date and author from front matter, a listed doc from LISTED_DOCS', () => {
    const paper = catalog.docForSlug('writing-length');
    assert.deepEqual([paper.title, paper.date, paper.author], ['A fixture paper on writing length', '2026-03-01', 'Fixture Author']);
    const listed = catalog.docForSlug('doc/ladder');
    const row = LISTED_DOCS.find(d => d.path === 'ladder.md');
    assert.deepEqual([listed.title, listed.date, listed.author], ['The fixture ladder', row.date, row.author]);
  });

  test('an essay\'s summary skips its italic subtitle; a paper\'s and a listed doc\'s is the first paragraph', () => {
    assert.match(catalog.docForSlug('fixture-essay').summary, /^The fixture essay's opening paragraph/);
    assert.match(catalog.docForSlug('writing-length').summary, /^This fixture paper stands in/);
    assert.match(catalog.docForSlug('doc/ladder').summary, /^A listed document with no front matter/);
  });

  test('links are rewritten: an anchor resolves, a Library doc stays in the Library, another repo file goes to GitHub', () => {
    const doc = catalog.docForSlug('writing-length');
    assert.ok(doc.headings.includes('method'));
    assert.match(doc.html, /<a href="#method">method<\/a>/);
    assert.match(doc.html, /<a href="\/library\/fixture-essay">the fixture essay<\/a>/);
    assert.ok(doc.html.includes(`href="${GITHUB_BASE}`), 'a repo file links to GitHub');
    assert.match(doc.html, /<img src="\/library\/figures\/fixture\/chart\.svg"/);
    assert.ok(catalog.figureFor('fixture/chart.svg'), 'the figure is in the figure map');
    assert.equal(doc.figureCount, 1);
  });

  test('backlinks are each document that links to it, newest first', () => {
    assert.deepEqual(catalog.backlinksFor('writing-length').map(d => d.slug), ['doc/ladder', 'fixture-essay']);
    assert.deepEqual(catalog.backlinksFor('fixture-essay').map(d => d.slug), ['writing-length']);
  });

  test('a rendered table sits inside the scroll wrapper', () => {
    assert.match(catalog.docForSlug('writing-length').html, /<div class="library-doc__table-wrap"[^>]*><table>/);
  });

  test('search ranks a title hit, highlights the terms and escapes the query', () => {
    const { results } = catalog.search('fixture writing');
    assert.equal(results[0].doc.slug, 'writing-length');
    assert.match(results[0].snippet, /<mark>/);
    assert.deepEqual(catalog.search('').results, []);
  });
});

// LIN-4762 (plan-c5bab815 decision 2): Start here lists only what the docs root serves. The real list names the
// Archive and five documents; a public tree holds neither the archive nor the papers, so a link there would 404.
describe('Start here lists only what the docs root serves (LIN-4762)', () => {
  let empty;
  before(() => { empty = mkdtempSync(join(tmpdir(), 'library-empty-')); });
  after(() => rmSync(empty, { recursive: true, force: true }));

  test('with the archive and some documents: those items, in the list\'s order, and nothing that would 404', () => {
    assert.deepEqual(catalog.startHere.map(i => i.href || i.slug), ['/archive/2', 'doc/ladder', 'writing-length']);
    assert.ok(START_HERE.length > catalog.startHere.length, 'the real list names more than the fixture holds');
    const html = renderLibraryIndex(catalog);
    assert.match(html, /<h2>Start here<\/h2>/);
    assert.match(html, /<a href="\/archive\/2">/);
    assert.match(html, /<a href="\/library\/doc\/ladder">The fixture ladder<\/a>/);
    assert.doesNotMatch(html, /href="\/library\/doc\/the-folded-loop"/, 'no link to a document the root lacks');
  });

  test('with neither the archive nor the papers: no /archive link and no Start here section', () => {
    const bare = loadLibrary(empty);
    assert.deepEqual(bare.startHere, []);
    const html = renderLibraryIndex(bare);
    assert.doesNotMatch(html, /href="\/archive\//);
    assert.doesNotMatch(html, /Start here/);
  });

  test('a document page\'s next Start-here item is the next one the root serves', async () => {
    const html = await (await get('/library/doc/ladder')).text();
    assert.match(html, /href="\/library\/writing-length"/);
  });
});

describe('library routes', () => {
  test('every fixture document serves a page with one H1 and a .md equal to its bytes', async () => {
    for (const doc of catalog.docs) {
      const page = await get(`/library/${doc.slug}`);
      assert.equal(page.status, 200, `${doc.slug} page`);
      const main = /<main id="main"[^>]*>([\s\S]*?)<\/main>/.exec(await page.text());
      assert.equal((main[1].match(/<h1\b/g) || []).length, 1, `${doc.slug}: one H1`);
      const md = await get(`/library/${doc.slug}.md`);
      assert.equal(md.status, 200, `${doc.slug}.md`);
      assert.equal(await md.text(), readFileSync(doc.sourcePath, 'utf8'), `${doc.slug}.md bytes equal the source`);
    }
  });

  test('wrong-form slugs 404 (canonical URL per document)', async () => {
    for (const path of ['/library/ladder', '/library/doc/writing-length', '/library/nope']) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
    }
  });

  test('the fixture index shelves the essay, the papers and the listed doc, with a derived meta line', async () => {
    const html = await (await get('/library')).text();
    for (const shelf of ['Essays', 'Papers', 'Other documents', 'Archive editions']) assert.match(html, new RegExp(`<h2>${shelf}</h2>`));
    const papersSection = /<h2>Papers<\/h2>[\s\S]*?<\/section>/.exec(html)[0];
    assert.equal((papersSection.match(/data-testid="library-item-link"/g) || []).length, catalog.papers.length);
    assert.doesNotMatch(html, /href="\/library\/fixture-check"/, 'the check is not shelved');
    const entry = /<li class="library-item">(?:(?!<\/li>)[\s\S])*?href="\/library\/writing-length"[\s\S]*?<\/li>/.exec(html)[0];
    assert.match(/<p class="library-item__meta">([^<]*)<\/p>/.exec(entry)[1], /min read · 1 figure\b/);
  });

  test('a fixture document page has a back link, an aside and a folder GitHub link', async () => {
    const html = await (await get('/library/writing-length')).text();
    assert.match(html, /<a class="frame-back frame-public__back" href="\/library" data-testid="frame-back">← Library<\/a>/);
    assert.match(html, /<aside class="library-doc__aside">/);
    assert.ok(html.includes(`href="${GITHUB_TREE_BASE}`), 'GitHub link points at a folder');
    assert.match(html, /data-testid="library-markdown-link"/);
  });

  test('a fixture search works with no JavaScript and is noindexed', async () => {
    const res = await get('/library?q=fixture+writing');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    const html = await res.text();
    assert.ok(html.includes('href="/library/writing-length"'), 'the matching document is listed');
    assert.ok(html.includes('<mark>'));
  });

  test('unknown figure 404s', async () => {
    const res = await get('/library/figures/does/not/exist.svg');
    assert.equal(res.status, 404);
  });
});

// LIN-3345, Part B of LIN-3342: the crawler-facing files. The catalogue is the
// same `loadLibrary` instance the routes use, so the sitemap cannot drift from
// the routes by construction.
describe('crawler files (LIN-3345)', () => {
  test('/sitemap.xml lists the canonical, query-free URL set', async () => {
    const res = await get('/sitemap.xml');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');

    const xml = await res.text();
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    for (const loc of locs) {
      assert.ok(loc.startsWith(`${base}/`), `absolute loc: ${loc}`);
      assert.ok(!loc.includes('?'), `no query string in loc: ${loc}`);
    }
    assert.ok(locs.includes(`${base}/`));
    assert.ok(locs.includes(`${base}/library`));
    for (const doc of catalog.docs) {
      assert.ok(locs.includes(`${base}/library/${doc.slug}`), `${doc.slug} listed`);
    }
    for (const edition of catalog.archiveEditions) {
      assert.ok(locs.includes(`${base}/archive/${edition.n}`), `archive ${edition.n} listed`);
    }
    // `/`, `/library`, `/getting-started` (LIN-4085: the HTML form of the agent guide), then the documents and editions.
    assert.equal(locs.length, 3 + catalog.docs.length + catalog.archiveEditions.length);
    assert.ok(locs.includes(`${base}/getting-started`), 'the agent guide is listed');
    assert.ok(!locs.includes(`${base}/getting-started.md`), 'the .md form is for agents, not the sitemap');

    // `lastmod` only where the date is a real YYYY-MM-DD.
    const lastmods = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map(m => m[1]);
    const dated = catalog.docs.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d.date || ''));
    assert.equal(lastmods.length, dated.length);
    for (const value of lastmods) assert.match(value, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('every <loc> served by this router resolves 200 without noindex', async () => {
    const xml = await (await get('/sitemap.xml')).text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    // `/` is the landing, and Archive editions are served by server.js — both
    // outside this router; e2e covers those. Here prove every Library loc.
    const routerLocs = locs.filter(loc => new URL(loc).pathname.startsWith('/library'));
    assert.ok(routerLocs.length > 0);
    for (const loc of routerLocs) {
      const res = await fetch(loc, { redirect: 'manual' });
      assert.equal(res.status, 200, loc);
      assert.notEqual(res.headers.get('x-robots-tag'), 'noindex', loc);
    }
  });

  test('/robots.txt allows crawling and points at the sitemap', async () => {
    const res = await get('/robots.txt');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = await res.text();
    assert.match(body, /^User-agent: \*$/m);
    assert.match(body, /^Allow: \/$/m);
    assert.ok(body.includes(`Sitemap: ${base}/sitemap.xml`), 'absolute sitemap line');
    // Blocking the results page would hide its noindex from crawlers (A's rule).
    assert.ok(!/Disallow:/.test(body), 'no Disallow rules');
  });

  test('case-variant /Sitemap.xml reaches the same handler (pins the shared predicate)', async () => {
    const res = await get('/Sitemap.xml');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-type'), /application\/xml/);
  });

  // The real catalog cannot exercise these two claims (every doc has an ISO date
  // and no slug carries an XML-special character), so pin them directly against
  // the exported helpers — a mutation of either must turn these red.
  test('sitemapEntries omits `lastmod` unless the date is a real YYYY-MM-DD', () => {
    const entries = sitemapEntries({
      docs: [{ slug: 'a&b', date: '2026-01' }, { slug: 'c' }],
      archiveEditions: [],
    });
    const docEntries = entries.filter(e => e.path.startsWith('/library/'));
    assert.deepEqual(docEntries, [
      { path: '/library/a&b', lastmod: null },
      { path: '/library/c', lastmod: null },
    ]);
  });

  test('escapeXml escapes every XML-special character', () => {
    assert.equal(escapeXml(`a&b<"'>`), 'a&amp;b&lt;&quot;&apos;&gt;');
  });
});

describe('figure dark-mode theme (LIN-3351)', () => {
  test("the transform's dark values equal the .theme-dark tokens in style.css (drift guard)", () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'public', 'style.css'), 'utf8');
    const block = /^\.theme-dark\s*\{([^}]*)\}/m.exec(css)[1];
    const token = name => new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,8})`).exec(block)[1].toLowerCase();
    assert.deepEqual({ ...DARK_PALETTE }, {
      bg: token('bg'), panel: token('bg-muted'), fg: token('fg'), dim: token('fg-dim'), border: token('border'),
    });
  });

  test('themeSvg is idempotent and rebuilds rather than stacks the block', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="#fff"/><text fill="#1f2937">x</text></svg>';
    const once = themeSvg(svg);
    assert.equal(themeSvg(once), once);
    assert.equal(once.match(new RegExp(THEME_MARKER, 'g')).length, 1);
    assert.ok(once.includes('@media (prefers-color-scheme: dark)'));
  });

  test('translucent rects are flattened over white in the dark block only; circle opacity and white overlays are not', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg">'
      + '<rect fill="#000000" fill-opacity="0.5"/><circle fill="#2a78d6" fill-opacity="0.4"/>'
      + '<rect fill="#fff" fill-opacity="0.55"/><rect fill="#ffffff" fill-opacity="0.92"/></svg>';
    const out = themeSvg(svg);
    // Light render keeps the original markup (translucency still shows what is drawn under the rect)...
    assert.match(out, /<rect fill="#000000" fill-opacity="0.5"\/>/);
    // ...and the dark block carries the flattened solid.
    assert.ok(out.includes('rect[fill="#000000"][fill-opacity="0.5"]{fill:#808080;fill-opacity:1}'));
    assert.doesNotMatch(out, /circle\[fill="#2a78d6"\]\[fill-opacity/);
    assert.match(out, /<circle fill="#2a78d6" fill-opacity="0.4"\/>/);
    assert.match(out, /<rect fill="#fff" fill-opacity="0.55"\/>/, 'pale white overlay stays white');
    // Near-opaque white plates sit behind text that turns light, so only they get a dark rule.
    assert.match(out, /rect\[fill="#ffffff"\]\[fill-opacity="0.92"\]/);
    assert.doesNotMatch(out, /fill-opacity="0.55"\]/);
  });

  test('#111827 strokes (legend keys on the canvas) are remapped like the other dark neutrals', () => {
    const out = themeSvg('<svg xmlns="http://www.w3.org/2000/svg"><line stroke="#111827" stroke-dasharray="2 2"/></svg>');
    assert.match(out, /\[stroke="#111827"\][^{}]*\{stroke:#e6e6e6\}/);
  });

  test('white non-rect shapes (hollow markers) get the dark canvas fill; coloured shapes do not', () => {
    const out = themeSvg('<svg xmlns="http://www.w3.org/2000/svg"><circle fill="#fff" stroke="#1f2937"/><path fill="#ffffff" d="M0 0"/>'
      + '<circle fill="#ffffff" fill-opacity="0.9"/><circle fill="#2a78d6"/></svg>');
    assert.match(out, /circle\[fill="#fff"\]:not\(\[fill-opacity\]\)/);
    assert.match(out, /path\[fill="#ffffff"\]:not\(\[fill-opacity\]\)/);
    assert.match(out, /circle\[fill="#ffffff"\]\[fill-opacity="0.9"\]/);
    assert.doesNotMatch(out, /circle\[fill="#2a78d6"\]/);
  });

  test('dark labels on light data fills are marked and left unremapped; others are not', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="100" height="40" fill="#fff"/>'
      + '<rect x="10" y="10" width="40" height="20" fill="#cbd5e1"/><text x="30" y="24" fill="#1f2937" text-anchor="middle">on</text>'
      + '<rect x="60" y="10" width="30" height="20" fill="#1e40af"/><text x="75" y="24" fill="#1f2937">dark data</text>'
      + '<text x="5" y="8" fill="#1f2937">canvas</text></svg>';
    const out = themeSvg(svg);
    assert.match(out, /<text data-on-fill="1" x="30"/, 'label over a pale data fill is marked');
    assert.doesNotMatch(out, /<text data-on-fill="1" x="75"/, 'label over a saturated (dark) fill is not');
    assert.doesNotMatch(out, /<text data-on-fill="1" x="5"/, 'label on the white canvas is not');
    assert.match(out, /text\[fill="#1f2937"\]:not\(\[data-on-fill\]\)/);
    assert.equal(themeSvg(out), out, 'marking is idempotent');
  });

  test('dark-neutral data fills are lifted off the canvas', () => {
    const out = themeSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="5" height="5" fill="#1f2937"/></svg>');
    assert.match(out, /rect\[fill="#1f2937"\],circle\[fill="#1f2937"\],path\[fill="#1f2937"\]\{fill:#4b5563\}/);
  });

  test('LIGHT_ONLY figures get an empty dark block and stay light', () => {
    assert.deepEqual([...LIGHT_ONLY], ['steady-base-menu/menu-size-vs-risk.svg']);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#fff"/></svg>';
    const out = themeSvg(svg, LIGHT_ONLY[0]);
    assert.ok(out.includes(`<style ${THEME_MARKER}="light-only">`));
    assert.doesNotMatch(out, /prefers-color-scheme/);
    assert.equal(themeSvg(out, LIGHT_ONLY[0]), out);
  });

  // LIN-3980: the OS-dark path reaches the figures through the one dark mechanism
  // (the pre-paint script adds theme-dark), so library.css keeps no second
  // body.is-landing copy of the figure rules.
  test('library.css sets the figure color-scheme through the one .theme-dark mechanism, scoped to Library figures', () => {
    // What applies to the figure selectors, in the Library page's sheet order (LIN-4015: asked of the helper).
    const sheets = readSheets(['/style.css', '/library.css']);
    assert.equal(declOf(sheets, '.library-doc__body img', 'color-scheme'), 'light');
    assert.equal(declOf(sheets, '.theme-dark .library-doc__body img', 'color-scheme'), 'dark');
    assert.deepEqual(readSheets(['/library.css'])[0].rules.flatMap((rule) => rule.selectors).filter((sel) => sel.includes('body.is-landing')), [], 'library.css keeps no body.is-landing copy');
    // The light-only figure is dimmed on the dark path, by exact src.
    assert.equal(declOf(sheets, '.theme-dark .library-doc__body img[src$="/steady-base-menu/menu-size-vs-risk.svg"]', 'filter'), 'brightness(0.85)');
  });

  test('library.css scrolls the table wrapper and wraps long unbroken runs with break-word, not anywhere', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'public', 'library.css'), 'utf8');
    assert.match(css, /\.library-doc__table-wrap\s*\{[^}]*overflow-x:\s*auto/);
    assert.match(css, /\.library-doc__body\s*\{[^}]*overflow-wrap:\s*break-word;/);
    assert.doesNotMatch(css, /overflow-wrap:\s*anywhere/);
  });
});
