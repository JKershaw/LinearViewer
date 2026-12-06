// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared Page Shell Component
 *
 * Renders the single HTML-document contract for every full page in the app
 * (the `<!DOCTYPE>` … `</html>` wrapper, `<head>` links, body attributes, and
 * the post-content `<script>` block). A template-literal helper in the same
 * style as `renderFrame`/`renderSection` — NOT a new rendering system.
 *
 * This module is also the single seam for embedding JSON data into a page:
 * `embedJson()` is the one hardener, routed through the `embeddedData` field so
 * every page gets the same `<script>`-breakout-safe escaping (LIN-455 / 0A′).
 */

import { createHash } from 'node:crypto';
import { FAVICON_BASE64 } from '../utils/html.js';
import { harnessModelsBlock } from '../model-routing-harnesses.js';

/**
 * Pre-paint theme bootstrap (LIN-785, LIN-3980).
 *
 * Emitted as the first thing in `<head>` so it runs BEFORE first paint and the
 * page never flashes light-then-dark (FOUC-free). It reads the persisted `theme`
 * cookie (written by the global toggle / seeded from UserPreferencesStore at
 * login) and adds `theme-dark` to `<html>` when the user chose dark. Default —
 * no cookie, or any value other than `dark` — is light (no class). This is the
 * ONE seam that makes the toggle global without threading a `theme` param
 * through all ~30 renderPage call sites. Kept tiny, inline, and try/guarded so a
 * cookie-less or restricted environment degrades silently to light.
 *
 * LIN-3980: a page that opts in (`followSystemTheme`, which sets
 * `data-theme-system` on `<html>`) with NO cookie follows `prefers-color-scheme`
 * instead. A stored preference always wins, light included. This is the only
 * dark mechanism for the landing; it replaces a second copy of the dark tokens
 * under a media query. The gate is an attribute, so every page runs this same
 * script (one hash, one CSP entry).
 */
export const THEME_PREPAINT_SCRIPT_BODY =
  `(function(){try{var h=document.documentElement;var m=/(?:^|;\\s*)theme=(dark|light)/.exec(document.cookie);var dark=m?m[1]==='dark':(h.hasAttribute('data-theme-system')&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(dark){h.classList.add('theme-dark');}}catch(e){}})();`;
const THEME_PREPAINT_SCRIPT = `<script>${THEME_PREPAINT_SCRIPT_BODY}</script>`;

/**
 * The CSP `script-src` hash for {@link THEME_PREPAINT_SCRIPT} (LIN-3344).
 *
 * Public pages that pin their only inline script by hash (the Library) need the
 * digest of the script's *body* — the bytes between `<script>` and `</script>`,
 * which is what a browser hashes. The body is extracted from the constant here,
 * never copied, so the policy cannot drift from the markup: if this script ever
 * changes, the hash changes with it.
 *
 * Note this hashes only the pre-paint theme script. `renderPage` can also emit
 * an `embeddedData` inline script; callers that pin a hash must pass no
 * `embeddedData` (the Library does not).
 *
 * @returns {string} `sha256-<base64>` of the script body.
 */
export function themePrepaintScriptHash() {
  return scriptBodyHash(THEME_PREPAINT_SCRIPT_BODY);
}

/**
 * The CSP `script-src` hash of an inline script body (LIN-3420): `sha256-<base64>`
 * over the exact bytes between `<script>` and `</script>`, which is what a
 * browser hashes. Every inline script the app emits is pinned through this one
 * helper.
 *
 * @param {string} body
 * @returns {string}
 */
export function scriptBodyHash(body) {
  return `sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}`;
}

/**
 * The one constant inline script that turns `embeddedData` JSON blocks into
 * `window.<globalVar>` globals (LIN-3420). The data itself lives in
 * `<script type="application/json" data-global="X">` blocks, which a browser
 * never executes (so CSP does not gate them); this loader is the only
 * executable inline code, so its hash is fixed and the policy can pin it.
 * It runs before the page's `<script src>` files, which read the globals.
 */
export const DATA_LOADER_SCRIPT_BODY =
  `(function(){document.querySelectorAll('script[type="application/json"][data-global]').forEach(function(el){window[el.getAttribute('data-global')]=JSON.parse(el.textContent);});})();`;

/** The CSP `script-src` hash for {@link DATA_LOADER_SCRIPT_BODY}. */
export function dataLoaderScriptHash() {
  return scriptBodyHash(DATA_LOADER_SCRIPT_BODY);
}

const GLOBAL_VAR_PATTERN = /^[A-Za-z_$][\w$]*$/;

/** The window global the client reads the harness list from (lib/model-routing-harnesses.js). */
const HARNESS_MODELS_GLOBAL = '__HARNESS_MODELS__';

/**
 * Safe JSON for embedding inside a `<script>` block.
 *
 * - `<` → `<` blocks `</script>` breakout
 * - U+2028 / U+2029 → escaped so ES5 parsers don't see a line terminator
 *
 * @param {*} value
 * @returns {string}
 */
export function embedJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Render a complete HTML document.
 *
 * `scripts`, `bodyClass`, `bodyAttrs`, `headExtra`, `viewport`,
 * `htmlComment`, and `embeddedData` are all optional. Pages reach this shell
 * through the frame (lib/components/frame.js); only the landing, the frame
 * census's one named exception (tests/unit/frame-census.test.js), calls it directly.
 *
 * @param {Object} opts
 * @param {string} opts.title - Full, already-escaped `<title>` text.
 * @param {string[]} [opts.stylesheets] - Ordered stylesheet hrefs, emitted
 *   verbatim. NOT auto-prepended with `/style.css` — per-page order differs.
 * @param {string} [opts.bodyClass] - `class` attribute value for `<body>`.
 * @param {string} [opts.bodyAttrs] - Extra raw `<body>` attributes (e.g.
 *   `data-provider-name="Linear"`), already escaped by the caller.
 * @param {string} [opts.headExtra] - Extra `<head>` markup emitted after the
 *   favicon link and before the stylesheets (e.g. `<meta name="robots" …>`).
 * @param {string} [opts.viewport] - `<meta name="viewport">` content.
 * @param {string} [opts.htmlComment] - Comment text emitted between the
 *   `<!DOCTYPE>` and `<html>` lines (e.g. the AI-agents llms.txt pointer).
 * @param {boolean} [opts.followSystemTheme] - LIN-3980: opt this page in to
 *   following `prefers-color-scheme` when the visitor has no stored theme (see
 *   THEME_PREPAINT_SCRIPT_BODY). Sets `data-theme-system` on `<html>`.
 * @param {string} [opts.content] - Body content HTML (scripts excluded).
 *   Includes the page's chrome (the frame draws it; LIN-4568 retired the old
 *   `nav` slot with the old bar).
 * @param {Array<string|{module: string}>} [opts.scripts] - `<script src>` hrefs, emitted after the
 *   embedded-data script. A `{ module }` entry (LIN-4446) is emitted as `<script type="module">`.
 * @param {{globalVar: string, value: *}} [opts.embeddedData] - Data embedded as
 *   `window.<globalVar>` by a hashed loader (LIN-3420), serialized through
 *   {@link embedJson} into a non-executable JSON block.
 * @returns {string} Complete HTML document.
 */
export function renderPage({
  title,
  stylesheets = [],
  bodyClass,
  bodyAttrs,
  headExtra,
  viewport = 'width=device-width, initial-scale=1.0',
  htmlComment,
  content = '',
  scripts = [],
  embeddedData,
  followSystemTheme = false
} = {}) {
  const headLines = [
    '<head>',
    '  <meta charset="UTF-8">',
    // Theme bootstrap runs before paint, ahead of the title/stylesheets, so the
    // persisted dark preference is applied with no flash of the light default.
    `  ${THEME_PREPAINT_SCRIPT}`,
    `  <meta name="viewport" content="${viewport}">`,
    `  <title>${title}</title>`,
    `  <link rel="icon" type="image/png" href="data:image/png;base64,${FAVICON_BASE64}">`,
    '  <link rel="icon" type="image/png" sizes="32x32" href="/logo/favicon-32x32.png">',
    '  <link rel="icon" type="image/png" sizes="16x16" href="/logo/favicon-16x16.png">',
    '  <link rel="icon" type="image/x-icon" href="/logo/favicon.ico">',
    '  <link rel="apple-touch-icon" sizes="180x180" href="/logo/apple-touch-icon.png">'
  ];
  if (headExtra) headLines.push(`  ${headExtra}`);
  for (const href of stylesheets) {
    headLines.push(`  <link rel="stylesheet" href="${href}">`);
  }
  headLines.push('</head>');

  const bodyAttrStr = `${bodyClass ? ` class="${bodyClass}"` : ''}${bodyAttrs ? ` ${bodyAttrs}` : ''}`;

  // Body segments, each indented by 2 spaces (matching the original template
  // interpolation, which indents only each segment's first line).
  const bodyParts = [];
  if (content) bodyParts.push(content);
  // LIN-3855: every page that loads /common.js also gets the one harness list (what each harness can
  // run), so the client and the server read the same copy. It is one more data block, and the loader
  // runs once for all blocks, so a page that already passed `embeddedData` gets one loader, not two.
  const dataBlocks = [];
  if (embeddedData) {
    // The global name now lands in an attribute (it was raw-interpolated JS), so
    // it must be a plain identifier.
    if (!GLOBAL_VAR_PATTERN.test(embeddedData.globalVar)) {
      throw new Error(`renderPage: invalid embeddedData.globalVar ${JSON.stringify(embeddedData.globalVar)}`);
    }
    dataBlocks.push({ globalVar: embeddedData.globalVar, value: embeddedData.value });
  }
  if (scripts.includes('/common.js')) {
    dataBlocks.push({ globalVar: HARNESS_MODELS_GLOBAL, value: harnessModelsBlock() });
  }
  if (dataBlocks.length) {
    for (const block of dataBlocks) {
      bodyParts.push(`<script type="application/json" data-global="${block.globalVar}">${embedJson(block.value)}</script>`);
    }
    bodyParts.push(`<script>${DATA_LOADER_SCRIPT_BODY}</script>`);
  }
  for (const src of scripts) {
    if (typeof src === 'string') {
      bodyParts.push(`<script src="${src}"></script>`);
    } else if (src && typeof src.module === 'string') {
      // LIN-4446: a module entry is deferred and may import; strings stay classic.
      bodyParts.push(`<script type="module" src="${src.module}"></script>`);
    } else {
      throw new Error(`renderPage: invalid script entry ${JSON.stringify(src)}`);
    }
  }
  const bodyInner = bodyParts.map(part => `  ${part}`).join('\n');

  const docComment = htmlComment ? `\n<!-- ${htmlComment} -->` : '';

  return `<!DOCTYPE html>${docComment}
<html lang="en"${followSystemTheme ? ' data-theme-system' : ''}>
${headLines.join('\n')}
<body${bodyAttrStr}>
${bodyInner}
</body>
</html>`;
}
