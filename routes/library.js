// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Harbour Library routes (LIN-3344, Part A of LIN-3342).
 *
 * Public, session-less, read-only surfaces:
 *   GET /library                 — index, or results when `?q=`
 *   GET /library/doc/:slug(.md)  — a listed document (registered before the paper form)
 *   GET /library/:slug(.md)      — a paper or essay
 *   GET /library/figures/*       — the SVG, PNG and WebP figures, script-blocked
 *
 * Canonical URL per document: papers at `/library/<slug>`, listed docs at
 * `/library/doc/<slug>` only (the other form 404s). Slug lookup is a Map, so a
 * traversal like `/library/../server.js` is a 404 by construction.
 *
 * Every response carries `X-Content-Type-Options: nosniff`; HTML pages pin
 * their inline theme script, and the Baby emulator where a page has one, by
 * hash (`script-src 'sha256-…'`, no `'self'`); `.md` is `text/markdown; charset=utf-8` under a sandbox CSP;
 * figures are `image/svg+xml`, `image/png` or `image/webp` under a
 * script-blocking CSP.
 *
 * `docsRoot` is injectable so the fixture docs root (tests/fixtures/library-docs/: the hostile document and a small
 * shelf) can be rendered without touching the real tree (LIN-4762).
 */

import { extname } from 'node:path';
import { Router } from 'express';
import { renderErrorPage } from '../lib/render.js';
import { themePrepaintScriptHash } from '../lib/components/page.js';
import { DEFAULT_DOCS_ROOT, FIGURE_TYPES, loadLibrary } from '../lib/library.js';
import { babyScriptHash } from '../lib/library-baby.js';
import { renderLibraryDoc, renderLibraryIndex } from '../lib/render-library.js';
import { isPublicLibraryPath } from '../lib/guest-task-path.js';
import { publicOrigin, configuredPublicOrigin } from '../lib/public-origin.js';
import { isProduction } from '../lib/deployment-mode.js';

/**
 * The HTML CSP: only the shell's inline theme script and the Baby emulator may
 * run, each pinned by its hash (the emulator only appears beside a ```baby
 * figure; lib/library-baby.js).
 */
export const LIBRARY_CSP = `default-src 'none'; script-src '${themePrepaintScriptHash()}' '${babyScriptHash()}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'`;

/** The `.md` CSP: nothing loads, and the response is sandboxed. */
export const MARKDOWN_CSP = "default-src 'none'; sandbox";

/** The figure CSP: an SVG may style itself, but may not run script or load. */
export const FIGURE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

/**
 * The origin the crawler files may name (LIN-4682). The configured public origin; outside production, the public-page
 * origin (a validated Host), so local use and tests are unchanged. In production with none configured: null, and the
 * caller says nothing rather than guess, since a sitemap naming the wrong site is worse than none.
 * @returns {string|null}
 */
function crawlerOrigin(req, env) {
  const configured = configuredPublicOrigin(env);
  if (configured !== null) return configured;
  return isProduction(env) ? null : publicOrigin(req, { env, safeHost: true });
}

/** XML-escape a value destined for a sitemap `<loc>`/`<lastmod>`. */
export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Every canonical, query-free URL the sitemap lists. The set is derived from
 * the catalog by construction (never hand-written), so it cannot drift from the
 * routes: the two top-level public pages, every served document at its one
 * canonical path, and every Archive edition. No `?q=` URL can appear — the loop
 * never builds one.
 *
 * The loop walks the *served* set (`catalog.docs`), not the shelves: a document
 * unshelved by its `kind` is still reachable and stays in the sitemap, so no
 * published URL drops out (LIN-3350).
 *
 * @param {ReturnType<import('../lib/library.js').loadLibrary>} catalog
 * @returns {{path: string, lastmod: string|null}[]}
 */
export function sitemapEntries(catalog) {
  const entries = [
    { path: '/', lastmod: null },
    { path: '/library', lastmod: null },
    // LIN-4085: the HTML form of the agent guide (the .md form is for agents, not crawlers).
    { path: '/getting-started', lastmod: null },
  ];
  for (const doc of catalog.docs) {
    // `lastmod` only when the date is a real `YYYY-MM-DD`; omit rather than invent.
    const lastmod = /^\d{4}-\d{2}-\d{2}$/.test(doc.date || '') ? doc.date : null;
    entries.push({ path: `/library/${doc.slug}`, lastmod });
  }
  for (const edition of catalog.archiveEditions) {
    entries.push({ path: `/archive/${edition.n}`, lastmod: null });
  }
  return entries;
}

/**
 * @param {Object} [deps]
 * @param {string} [deps.docsRoot] - Injectable docs root (defaults to `<repo>/docs`).
 * @returns {import('express').Router}
 */
export function createLibraryRouter({ docsRoot = DEFAULT_DOCS_ROOT, env = process.env } = {}) {
  /** The absolute origin for canonical tags: the configured public origin, else the public-page rule (LIN-3692, LIN-4682). */
  const baseUrl = (req) => publicOrigin(req, { env, safeHost: true });

  // Prime the catalog at mount, off the request path (the walk + render is
  // ~150 ms; a first request should not pay it).
  const catalog = loadLibrary(docsRoot);

  const router = Router();

  // Header hygiene scoped to public Library paths only, so mounting the router
  // at `/` cannot touch the rest of the app. Uses the shared case-insensitive
  // predicate so a route Express serves case-insensitively (`/Library/x`) still
  // gets the header; a second, case-sensitive copy here would drift (LIN-3344
  // review F2).
  router.use((req, res, next) => {
    if (isPublicLibraryPath(req.path)) res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  function sendDoc(req, res, slug) {
    const doc = catalog.docForSlug(slug);
    if (!doc) return notFound(res);
    res.set('Content-Security-Policy', LIBRARY_CSP);
    if (req.query.q) res.set('X-Robots-Tag', 'noindex');
    const canonicalUrl = `${baseUrl(req)}/library/${doc.slug}`;
    return res.send(renderLibraryDoc(doc, catalog, { canonicalUrl }));
  }

  function sendMarkdown(res, slug) {
    const doc = catalog.docForSlug(slug);
    if (!doc) return notFound(res);
    res.set('Content-Type', 'text/markdown; charset=utf-8');
    res.set('Content-Security-Policy', MARKDOWN_CSP);
    return res.send(doc.raw);
  }

  function notFound(res) {
    res.set('Content-Security-Policy', LIBRARY_CSP);
    return res.status(404).send(renderErrorPage('Page not found', 'There is no Library document at that address.'));
  }

  // ── Crawler files (LIN-3345) ───────────────────────────────────────────────
  // Public, session-less, and nosniff'd by the shared predicate above. The
  // sitemap reuses this router's catalog; no new auth surface. Its URLs come only from the configured origin in
  // production (LIN-4682): with none, a 503 that no cache keeps, so a forged Host can never be cached as the sitemap.
  router.get('/sitemap.xml', (req, res) => {
    const base = crawlerOrigin(req, env);
    if (base === null) {
      res.set('Cache-Control', 'no-store');
      return res.status(503).type('text/plain').send('The sitemap is not available: PUBLIC_ORIGIN is not set.\n');
    }
    const urls = sitemapEntries(catalog).map(({ path, lastmod }) => {
      const loc = `<loc>${escapeXml(`${base}${path}`)}</loc>`;
      return `  <url>${loc}${lastmod ? `<lastmod>${escapeXml(lastmod)}</lastmod>` : ''}</url>`;
    }).join('\n');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(xml);
  });

  // robots.txt deliberately has no `Disallow: /library?q=`: a crawler blocked
  // from fetching a results page never sees its `X-Robots-Tag: noindex`, so
  // blocking it would weaken A's mechanism. It lists no app paths either — a
  // site-wide crawl policy is outside this ticket.
  // With no origin to name (production, none configured; LIN-4682) it drops the Sitemap line rather than fail: a
  // robots.txt 5xx reads as "disallow all" to crawlers.
  router.get('/robots.txt', (req, res) => {
    const base = crawlerOrigin(req, env);
    const body = `User-agent: *\nAllow: /\n${base === null ? '' : `Sitemap: ${base}/sitemap.xml\n`}`;
    res.set('Content-Type', 'text/plain; charset=utf-8');
    return res.send(body);
  });

  // ── Listed documents first (so `/library/doc/...` cannot fall to `:slug`) ──
  router.get('/library/doc/:slug.md', (req, res) => sendMarkdown(res, `doc/${req.params.slug}`));
  router.get('/library/doc/:slug', (req, res) => sendDoc(req, res, `doc/${req.params.slug}`));

  // ── Papers and essays ──────────────────────────────────────────────────────
  router.get('/library/:slug.md', (req, res) => sendMarkdown(res, req.params.slug));
  router.get('/library/:slug', (req, res) => sendDoc(req, res, req.params.slug));

  // ── Figures ────────────────────────────────────────────────────────────────
  router.get('/library/figures/*', (req, res) => {
    const rel = req.params[0];
    const abs = catalog.figureFor(rel);
    if (!abs) return notFound(res);
    res.set('Content-Security-Policy', FIGURE_CSP);
    res.set('Cache-Control', 'public, max-age=3600');
    res.type(FIGURE_TYPES[extname(abs)]);
    return res.sendFile(abs);
  });

  // ── Index / search ─────────────────────────────────────────────────────────
  router.get('/library', (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    res.set('Content-Security-Policy', LIBRARY_CSP);
    if (query.trim() !== '') res.set('X-Robots-Tag', 'noindex');
    const canonicalUrl = `${baseUrl(req)}/library`;
    return res.send(renderLibraryIndex(catalog, { query, canonicalUrl }));
  });

  return router;
}