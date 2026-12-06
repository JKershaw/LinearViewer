// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared Page Header Component (LIN-462, Phase A.2)
 *
 * The page-level `<header>` primitive: an `<h1>` title plus an optional
 * tagline subtitle. A pure `renderPageHeader() → HTML string` helper in the
 * same idiom as `renderSection`/`renderFrame` — no
 * framework, no build step.
 *
 * It owns the page `<h1>` and its subtitle. In-card `h2`/`h3` headings stay
 * with `section` (LIN-461) — the two never both claim a heading. The simplest
 * shape, widest reach: ~14 pages previously hand-rolled
 * `<header><h1>…</h1><p class="X-subtitle">…</p></header>` with per-page CSS.
 *
 * Canonical look lives in `public/style.css` on Phase-0 tokens:
 *   .page-header              layout (left-aligned, margin, the title size; LIN-4009)
 *   .page-header__subtitle    the tagline — absorbs the former `*-subtitle` rules
 *
 * `title`/`subtitle` are escaped here (the API contract: plain text in). For
 * pre-built heading markup (e.g. an `experimental` span) pass `titleHtml`
 * instead, which is emitted raw. The same goes for a summary with markup in it:
 * `subtitleHtml` (LIN-4009) is emitted raw, so its caller escapes its own parts.
 *
 * @param {Object} opts
 * @param {string} [opts.title] - Heading text (escaped). Omitted if `titleHtml`.
 * @param {string} [opts.titleHtml] - Pre-built heading markup, emitted raw.
 *   Wins over `title`. (LIN-4567 removed `titleHref`: it linked the "Harbour"
 *   brand h1 home, and the public frame's wordmark does that now.)
 * @param {string} [opts.subtitle] - Tagline text (escaped). Omitted ⇒
 *   title-only header (no `<p>`).
 * @param {string} [opts.subtitleHtml] - Pre-built summary markup, emitted raw.
 *   Wins over `subtitle`.
 * @param {string} [opts.headerClass] - Extra class(es) on the `<header>`.
 * @returns {string} Page header HTML.
 */
import { escapeHtml } from '../utils/html.js';

export function renderPageHeader({
  title,
  titleHtml,
  subtitle,
  subtitleHtml,
  headerClass,
} = {}) {
  const classes = ['page-header'];
  if (headerClass) classes.push(headerClass);

  const inner = titleHtml != null && titleHtml !== '' ? titleHtml : escapeHtml(title);
  const headingHtml = `<h1>${inner}</h1>`;

  let subtitleBlock = '';
  if (subtitleHtml != null && subtitleHtml !== '') {
    subtitleBlock = `\n    <p class="page-header__subtitle">${subtitleHtml}</p>`;
  } else if (subtitle != null && subtitle !== '') {
    subtitleBlock = `\n    <p class="page-header__subtitle">${escapeHtml(subtitle)}</p>`;
  }

  return `<header class="${classes.join(' ')}">
    ${headingHtml}${subtitleBlock}
  </header>`;
}
