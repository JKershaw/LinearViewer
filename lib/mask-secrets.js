/**
 * Plain-text secret masking over the `lib/secret-scan.js` rules (LIN-4556, LIN-4508 piece A).
 *
 * The one place a text's secret hits become `[redacted]`. Two callers today:
 *   - `maskSecretsInHtml` (`lib/mask-secrets-in-html.js`, render-time masking of shared task
 *     pages) maps decoded HTML text back to source offsets and then uses `secretRangesIn`
 *     and `spliceMask` from here, so the HTML path and the plain-text path cannot drift
 *     (pinned byte-identical by tests/unit/lin-4556-mask-html-golden.test.js);
 *   - feedback intake (`lib/dispatch-feedback-masking.js`, called from `addFeedback`), which
 *     masks a run's words before they are stored.
 * `maskSecretsInText` is exported by name so a reader can mask rows stored before intake
 * masking existed (LIN-4508 piece E).
 *
 * Rules: every `findSecretMatches` hit is masked, in the text as given and in the text with its
 * markdown backslash escapes removed (what a reader sees once it is rendered, LIN-4676: Jira
 * escapes every `_`); overlapping or touching ranges collapse
 * into one `[redacted]`; no hit returns the SAME string (a clean text is byte-for-byte
 * unchanged); `hits` holds rule ids only, never matched text.
 */

import { findSecretMatches } from './secret-scan.js';
import { markdownEscapeRegex } from './utils/markdown-escapes.js';

export const MASK = '[redacted]';

/**
 * LIN-4676: `text` with its markdown backslash escapes removed, and for each unit of the
 * result the `[from, to)` span of `text` it came from (an unescaped character spans its
 * backslash too). Null when `text` holds no escape, so the caller skips the second scan.
 *
 * @param {string} text
 * @returns {{text: string, from: number[], to: number[]}|null}
 */
function unescapeMarkdownWithMap(text) {
  if (!text.includes('\\')) return null;
  // The one CommonMark escape rule, shared with the Jira codec (lib/utils/markdown-escapes.js).
  const escapes = markdownEscapeRegex();
  let out = '';
  const from = [];
  const to = [];
  let pos = 0;
  let m;
  while ((m = escapes.exec(text)) !== null) {
    out += text.slice(pos, m.index);
    for (; pos < m.index; pos++) { from.push(pos); to.push(pos + 1); }
    from.push(m.index);
    to.push(m.index + 2);
    out += m[1];
    pos = m.index + 2;
  }
  if (pos === 0) return null;
  for (let k = pos; k < text.length; k++) { from.push(k); to.push(k + 1); }
  out += text.slice(pos);
  return { text: out, from, to };
}

/**
 * Every secret hit in `text` as a `[start, end)` range with its rule id, in rule order.
 * Zero-length matches are dropped.
 *
 * LIN-4676: the text is also scanned the way a reader sees it once markdown is rendered.
 * Jira's ADF reader escapes every `_` (`ghp\_…`, `lib/providers/jira/adf.js`), and the
 * browser's markdown renderer drops the backslashes, so a secret the raw scan cannot match
 * is shown whole. The hits of the unescaped copy are mapped back to the span they cover in
 * `text` (the backslashes inside a secret fall inside its range) and added after the raw
 * hits; a range both scans found is listed once. A text with no backslash escape skips the
 * second scan and returns exactly what the raw scan returns. Over-masking is the safe
 * direction: a `\_` inside a code span, which a renderer keeps, is masked the same way.
 *
 * @param {string} text
 * @returns {Array<{start: number, end: number, ruleId: string}>}
 */
export function secretRangesIn(text) {
  const out = [];
  for (const m of findSecretMatches(text)) {
    if (m.length === 0) continue;
    out.push({ start: m.index, end: m.index + m.length, ruleId: m.ruleId });
  }
  const unescaped = typeof text === 'string' ? unescapeMarkdownWithMap(text) : null;
  if (!unescaped) return out;
  const seen = new Set(out.map((r) => `${r.start}:${r.end}:${r.ruleId}`));
  for (const m of findSecretMatches(unescaped.text)) {
    if (m.length === 0) continue;
    const start = unescaped.from[m.index];
    const end = unescaped.to[m.index + m.length - 1];
    const key = `${start}:${end}:${m.ruleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ start, end, ruleId: m.ruleId });
  }
  return out;
}

/**
 * Splice one `MASK` over each merged range of `src`. Ranges may overlap, touch or arrive in
 * any order; they are merged first. No ranges returns `src` itself.
 *
 * @param {string} src
 * @param {Array<[number, number]>} ranges - `[start, end)` offsets into `src`
 * @returns {string}
 */
export function spliceMask(src, ranges) {
  if (ranges.length === 0) return src;
  const sorted = ranges.map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  let out = '';
  let pos = 0;
  for (const [s, e] of merged) {
    out += src.slice(pos, s) + MASK;
    pos = e;
  }
  out += src.slice(pos);
  return out;
}

/**
 * Mask every secret in a plain text.
 *
 * @param {string} text
 * @returns {{ text: string, hits: string[] }} `text` is the input itself when nothing matched
 */
export function maskSecretsInText(text) {
  if (typeof text !== 'string' || text.length === 0) return { text, hits: [] };
  const found = secretRangesIn(text);
  if (found.length === 0) return { text, hits: [] };
  return {
    text: spliceMask(text, found.map((r) => [r.start, r.end])),
    hits: [...new Set(found.map((r) => r.ruleId))]
  };
}
