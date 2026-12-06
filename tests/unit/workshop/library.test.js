// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3344 — the real Library shelf (moved from tests/unit/library.test.js by LIN-4762, LIN-4608 P2).
 *
 * The subject is private material: the real papers, essays and listed documents under `docs/`, which the public tree
 * does not ship (plan-c5bab815 decisions 1 and 3). These are the exhaustive witnesses over every real document: each
 * resolves its metadata and serves both a page and its verbatim `.md`, the shelves hold what the papers' own kinds say,
 * and the real figures carry their theme. The catalog, route and crawler logic is tested on the fixture docs root in
 * tests/unit/library.test.js, which ships.
 *
 * Hermetic: reads the real `docs/` tree and a loopback test server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/library.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { loadLibrary, GITHUB_BASE, DEFAULT_DOCS_ROOT } from '../../../lib/library.js';
import { createLibraryRouter } from '../../../routes/library.js';
import { LISTED_DOCS, START_HERE } from '../../../lib/library-metadata.js';
import { themeSvg, THEME_MARKER } from '../../../scripts/lib/figure-theme.mjs';
import { listFigures, FIGURES_DIR } from '../../../scripts/figure-theme.mjs';

const docsRoot = DEFAULT_DOCS_ROOT;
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

describe('library catalog', () => {
  test('every papers file on disk and the 15 listed docs is catalogued and served', () => {
    assert.equal(catalog.docs.length, papersOnDisk.length + LISTED_DOCS.length,
      'one catalog entry per .md file plus the listed docs');
    assert.equal(catalog.listed.length, LISTED_DOCS.length, 'all 15 listed docs resolve');
  });

  test('shelf membership comes from the document front matter kind (allow-list)', () => {
    // Every shelf entry declares a shelf kind; nothing else is shelved.
    assert.ok(catalog.essays.length > 0, 'essays shelf is non-empty');
    assert.ok(catalog.papers.length > 0, 'papers shelf is non-empty');
    for (const doc of catalog.essays) assert.equal(doc.docKind, 'essay', `${doc.slug}: docKind essay`);
    for (const doc of catalog.papers) assert.equal(doc.docKind, 'paper', `${doc.slug}: docKind paper`);

    // Every papers-folder document is either on a shelf or off it for a reason
    // its own kind states — never for its location or name.
    const shelved = new Set([...catalog.essays, ...catalog.papers].map(d => d.slug));
    const offShelf = catalog.docs.filter(d => d.kind === 'paper' && !shelved.has(d.slug));
    assert.ok(offShelf.length > 0, 'there are off-shelf documents');
    const shelfKinds = new Set(['essay', 'paper']);
    for (const doc of offShelf) {
      assert.ok(!shelfKinds.has(doc.docKind), `${doc.slug}: off-shelf for a non-shelf kind (${doc.docKind})`);
    }
    // The expected off-shelf set: 21 checks, the pre-registration, the data appendix.
    assert.equal(offShelf.length, 23, 'exactly the 23 non-shelf documents are off the shelves');
    for (const slug of [
      'survey-check', 'survey-check-7', 'steady-base-check', 'paid-where-written-check',
      'learning-while-the-tools-change-check', 'between-the-sessions-check',
      'what-should-an-agent-leave-behind-check', 'coherence-as-it-grows-check',
      'how-a-task-is-composed-check', 'lanes-across-the-seam-check',
      'replay-small-work-preregistration', 'what-should-an-agent-leave-behind-evidence',
    ]) {
      assert.ok(offShelf.some(d => d.slug === slug), `${slug} is off-shelf`);
    }
    // A paper whose name looks like a check stays on the shelf (kind is truth).
    assert.ok(catalog.papers.some(d => d.slug === 'what-the-reviews-checked'), 'what-the-reviews-checked stays on Papers');
  });

  test('off-shelf documents stay in the catalog and keep their URL', () => {
    const shelved = new Set([...catalog.essays, ...catalog.papers, ...catalog.listed].map(d => d.slug));
    const off = catalog.docs.filter(d => !shelved.has(d.slug));
    for (const doc of off) {
      assert.ok(catalog.bySlug.has(doc.slug), `${doc.slug}: still in bySlug`);
    }
  });

  test('every document has a title, date, author, summary and non-empty html', () => {
    for (const doc of catalog.docs) {
      assert.ok(doc.title, `${doc.slug}: title`);
      assert.ok(doc.date, `${doc.slug}: date`);
      assert.ok(doc.author, `${doc.slug}: author`);
      assert.ok(doc.summary, `${doc.slug}: summary`);
      assert.ok(doc.html.trim().length > 0, `${doc.slug}: html`);
    }
  });

  test('summaries carry no raw blockquote markers (R1)', () => {
    for (const doc of catalog.docs) {
      assert.doesNotMatch(doc.summary, /(^|\s)>(\s|$)/, `${doc.slug}: no raw '>' marker`);
    }
    assert.match(catalog.docForSlug('doc/charter').summary, /^Status: DRAFT/);
  });

  test('the 16 front-matter-less documents all get date and author from the tables', () => {
    const overrides = [
      'fleet-complexity-read',
      ...LISTED_DOCS.map(d => `doc/${d.path.replace(/\.md$/, '').split('/').pop()}`),
    ];
    assert.equal(overrides.length, 16);
    for (const slug of overrides) {
      const doc = catalog.docForSlug(slug);
      assert.ok(doc, `${slug} resolves`);
      assert.ok(doc.date && doc.author, `${slug} has date + author`);
    }
  });

  test('slugs are unique and no paper is named `doc` (which would shadow /library/doc)', () => {
    const slugs = catalog.docs.map(d => d.slug);
    assert.equal(new Set(slugs).size, slugs.length, 'unique slugs');
    assert.equal(catalog.docForSlug('doc'), null, 'no paper slug `doc`');
  });

  test('essays, papers and listed docs are newest first (undated last)', () => {
    const isSorted = list => list.every((doc, i) => {
      if (i === 0) return true;
      const prev = Date.parse(list[i - 1].date || 0);
      const cur = Date.parse(doc.date || 0);
      return prev >= cur;
    });
    assert.ok(isSorted(catalog.essays), 'essays sorted');
    assert.ok(isSorted(catalog.papers), 'papers sorted');
    assert.ok(isSorted(catalog.listed), 'listed sorted');
  });

  // Characterization guard: the excerpt skip rule is for the papers folder
  // only, so it must change the essays and nothing on the papers or listed
  // shelves. The fixture is the summaries as they were before this change.
  test('the excerpt rule changes only the essays, never a shelf paper or listed doc', () => {
    const before = JSON.parse(readFileSync(
      new URL('./library-doc-summaries.json', import.meta.url), 'utf8'));
    for (const doc of [...catalog.papers, ...catalog.listed]) {
      assert.equal(doc.summary, before[doc.slug], `${doc.slug}: summary unchanged`);
    }
    assert.equal(catalog.essays.length, 20, 'twenty essays (LIN-4485 adds nothing-fights-its-shape, LIN-4484 adds notes-across-the-border, LIN-4486 adds every-choice-was-right-at-the-time, LIN-4489 adds the-city-that-builds-itself, then after-the-peak, then fantastically-busy)');
    for (const doc of catalog.essays) {
      assert.notEqual(doc.summary, before[doc.slug], `${doc.slug}: no longer the italic subtitle`);
    }
  });

  test('figureCount equals the number of <img> tags', () => {
    for (const doc of catalog.docs) {
      assert.equal(doc.figureCount, (doc.html.match(/<img\b/g) || []).length, `${doc.slug}: figureCount`);
    }
    assert.ok(catalog.docs.some(d => d.figureCount > 0), 'at least one document has figures');
  });

  test('Start-here slugs all resolve', () => {
    for (const item of START_HERE) {
      if (!item.slug) continue;
      assert.ok(catalog.docForSlug(item.slug), `${item.slug} resolves`);
    }
  });

  test('every heading anchor resolves and no relative href/src survives', () => {
    for (const doc of catalog.docs) {
      const ids = new Set(doc.headings);
      for (const match of doc.html.matchAll(/href="#([^"]+)"/g)) {
        assert.ok(ids.has(match[1]), `${doc.slug}: anchor #${match[1]} resolves`);
      }
      for (const match of doc.html.matchAll(/(?:href|src)="([^"]+)"/g)) {
        const url = match[1];
        const ok = url.startsWith('#') || url.startsWith('/library/') ||
          /^https?:/i.test(url) || url.startsWith('mailto:');
        assert.ok(ok, `${doc.slug}: rewritten url is absolute or library-relative: ${url}`);
      }
    }
  });

  test('the three broken survey-check-7 links are preserved as written (GitHub URLs)', () => {
    const doc = catalog.docForSlug('survey-check-7');
    for (const name of ['held-or-fresh', 'survey-check-7', 'where-judgement-happens']) {
      const hrefs = [...doc.html.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
      const hit = hrefs.find(h => h.startsWith(GITHUB_BASE) && h.endsWith(`papers/harbour/${name}.md`));
      assert.ok(hit, `broken ${name} link goes to GitHub as written`);
    }
  });

  test('every image reference resolves into the figure map', () => {
    for (const doc of catalog.docs) {
      for (const match of doc.html.matchAll(/src="\/library\/figures\/([^"]+)"/g)) {
        assert.ok(catalog.figureFor(decodeURIComponent(match[1])), `${doc.slug}: figure ${match[1]}`);
      }
    }
  });

  test('backlinks are reciprocal', () => {
    let checked = 0;
    for (const doc of catalog.docs) {
      for (const back of catalog.backlinksFor(doc.slug)) {
        assert.ok(back.linkSlugs.has(doc.slug), `${back.slug} links to ${doc.slug}`);
        checked += 1;
      }
    }
    assert.ok(checked > 0, 'there is at least one backlink');
  });
});

describe('library routes', () => {
  test('every document serves a 200 page and a 200 .md equal to the file bytes', async () => {
    for (const doc of catalog.docs) {
      const page = await get(`/library/${doc.slug}`);
      assert.equal(page.status, 200, `${doc.slug} page`);
      assert.match(page.headers.get('content-type'), /text\/html/, `${doc.slug} page content-type`);
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

      const md = await get(`/library/${doc.slug}.md`);
      assert.equal(md.status, 200, `${doc.slug}.md`);
      assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8');
      assert.equal(md.headers.get('x-content-type-options'), 'nosniff');
      const body = await md.text();
      assert.equal(body, readFileSync(doc.sourcePath, 'utf8'), `${doc.slug}.md bytes equal the source`);
    }
  });

  // LIN-4567: the page sits in the public frame, whose one h1 is the document's name (its body H1's words when it has
  // one, which the body then loses) and whose subtitle is the byline. The tab title starts with the same name.
  test('every document page renders exactly one H1 with the byline right after it', async () => {
    for (const doc of catalog.docs) {
      const res = await get(`/library/${doc.slug}`);
      const html = await res.text();
      const main = /<main id="main"[^>]*>([\s\S]*?)<\/main>/.exec(html);
      assert.ok(main, `${doc.slug}: has a <main>`);
      const h1s = main[1].match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) || [];
      assert.equal(h1s.length, 1, `${doc.slug}: exactly one H1 in main (no duplicated title)`);
      assert.match(
        main[1],
        /<h1\b[\s\S]*?<\/h1>\s*<p class="page-header__subtitle">[^<]*min read/,
        `${doc.slug}: byline directly follows the H1`,
      );
      const name = /<h1>([^<]*)<\/h1>/.exec(h1s[0])?.[1];
      assert.ok(name, `${doc.slug}: the h1 is the page's name`);
      assert.ok(html.includes(`<title>${name} · Harbour</title>`), `${doc.slug}: the tab title names it`);
    }
  });

  test('the index shelves essays, papers and other documents with a derived meta line', async () => {
    const html = await (await get('/library')).text();
    assert.match(html, /<h2>Essays<\/h2>/);
    assert.match(html, /<h2>Papers<\/h2>/);
    assert.match(html, /<h2>Other documents<\/h2>/);
    assert.doesNotMatch(html, /Papers and essays/);
    // The papers shelf is a list of items, not every .md file on disk.
    const papersSection = /<h2>Papers<\/h2>[\s\S]*?<\/section>/.exec(html)[0];
    assert.equal((papersSection.match(/data-testid="library-item-link"/g) || []).length, catalog.papers.length);
    assert.doesNotMatch(papersSection, /survey-check/);

    const entry = slug => {
      const re = new RegExp(`<li class="library-item">(?:(?!</li>)[\\s\\S])*?href="/library/${slug}"[\\s\\S]*?</li>`);
      return re.exec(html);
    };
    // A dated, figure-heavy paper prints date · N min read · N figures.
    const costMix = entry('cost-mix')[0];
    const costMeta = /<p class="library-item__meta">([^<]*)<\/p>/.exec(costMix)[1];
    assert.match(costMeta, /min read/);
    assert.match(costMeta, new RegExp(`\\b${catalog.docForSlug('cost-mix').figureCount} figures`));
    // A zero-figure document omits the figure part entirely.
    const reviewLoops = entry('review-loops')[0];
    const reviewMeta = /<p class="library-item__meta">([^<]*)<\/p>/.exec(reviewLoops)[1];
    assert.match(reviewMeta, /min read/);
    assert.doesNotMatch(reviewMeta, /figure/);
  });

  test('the document page has a back link, an aside and a folder GitHub link', async () => {
    const html = await (await get('/library/cost-mix')).text();
    assert.match(html, /<a class="frame-back frame-public__back" href="\/library" data-testid="frame-back">← Library<\/a>/, 'back link to the Library (the public frame\'s way back)');
    assert.match(html, /<aside class="library-doc__aside">/, 'further-reading aside');
    assert.match(
      html,
      /href="https:\/\/github\.com\/JKershaw\/LinearViewer\/tree\/main\/docs\/papers\/harbour"/,
      'GitHub link points at the document folder',
    );
    assert.doesNotMatch(html, /\/blob\/main\/docs\/papers\/harbour\/cost-mix\.md/, 'not a file blob link');
    assert.match(html, /data-testid="library-markdown-link"/, 'Markdown link kept');
    assert.doesNotMatch(html, /library-doc__footer/, 'the old footer is gone');
  });

  test('search works with no JavaScript and is noindexed', async () => {
    const res = await get('/library?q=review+loops');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    const html = await res.text();
    assert.ok(html.includes('review-loops'), 'a matching document is listed');
    assert.ok(html.includes('<mark>'), 'a snippet highlight is present');
    assert.ok(!/<script>alert/.test(html), 'the query is escaped');
  });
});

describe('figure dark-mode theme (LIN-3351)', () => {
  const figureFiles = listFigures();

  test('every figure SVG carries the theme block (new or regenerated figures fail until themed)', () => {
    assert.ok(figureFiles.length > 0, 'figures found');
    const untreated = figureFiles
      .filter(f => !readFileSync(f, 'utf8').includes(`<style ${THEME_MARKER}=`))
      .map(f => relative(FIGURES_DIR, f));
    assert.deepEqual(untreated, [], `untreated figures — run \`npm run figures:theme\`: ${untreated.join(', ')}`);
  });

  test('every figure is exactly what the transform produces (no stale palette)', () => {
    const stale = figureFiles.filter(f => {
      const text = readFileSync(f, 'utf8');
      return themeSvg(text, relative(FIGURES_DIR, f)) !== text;
    }).map(f => relative(FIGURES_DIR, f));
    assert.deepEqual(stale, [], `stale figures — run \`npm run figures:theme\`: ${stale.join(', ')}`);
  });

  // LIN-3761 — wide tables need their own scroll box (root is overflow-x: clip).
  test('every rendered table sits inside a scroll wrapper, across the catalog', () => {
    let tables = 0;
    for (const doc of catalog.docs ?? catalog) {
      const html = doc.html ?? '';
      const n = (html.match(/<table[\s>]/g) || []).length;
      const w = (html.match(/<div class="library-doc__table-wrap"[^>]*><table[\s>]/g) || []).length;
      assert.equal(w, n, `${doc.slug}: ${n} tables, ${w} wrapped`);
      tables += n;
    }
    assert.ok(tables > 0, 'catalog has tables to check');
  });
});
