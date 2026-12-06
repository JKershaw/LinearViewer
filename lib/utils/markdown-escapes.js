// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one spelling of CommonMark's backslash-escape rule (LIN-4676).
 *
 * A backslash before any ASCII punctuation character is an escape: a renderer shows the
 * character and drops the backslash. Two readers depend on it agreeing with the renderer:
 *   - the Jira ADF reader/writer (`lib/providers/jira/adf.js`), which escapes on read and
 *     unescapes on write so text round-trips;
 *   - the secret masker core (`secretRangesIn`, `lib/mask-secrets.js`), which scans a text
 *     with its escapes removed, as a reader of the rendered markdown sees it;
 *   - the description editor (`lib/description-edit.js`), which matches a quoted span against
 *     the unescaped body.
 * The class and the unescape-with-span-map walk both live here, so none of them keeps a copy.
 * If either used its own class, an escape one honours and the other does not would round-trip
 * wrongly or let an escaped secret through the masker.
 */

/** A regex character-class source for one ASCII punctuation character (CommonMark's escapable set). */
export const ASCII_PUNCTUATION = '[!-/:-@[-`{-~]';

/**
 * A fresh global regex matching one backslash escape, the escaped character captured. Fresh per
 * call, so callers never share `lastIndex`. Matched left to right, `\\_` is an escaped backslash
 * followed by a plain `_`, as a renderer reads it.
 *
 * @returns {RegExp}
 */
export function markdownEscapeRegex() {
  return new RegExp(`\\\\(${ASCII_PUNCTUATION})`, 'g');
}

/**
 * `text` with its markdown backslash escapes removed, and for each unit of the result the
 * `[starts[i], ends[i])` span of `text` it came from. An unescaped character's span covers its
 * backslash too, so a match that starts on it consumes the backslash and never leaves a dangling
 * `\`. Escapes are read left to right, as `markdownEscapeRegex` matches them.
 *
 * @param {string} text
 * @returns {{ text: string, starts: number[], ends: number[] }}
 */
export function unescapeMarkdownWithMap(text) {
  const escapes = markdownEscapeRegex();
  let out = '';
  const starts = [];
  const ends = [];
  let pos = 0;
  let m;
  while ((m = escapes.exec(text)) !== null) {
    out += text.slice(pos, m.index);
    for (; pos < m.index; pos++) { starts.push(pos); ends.push(pos + 1); }
    starts.push(m.index);
    ends.push(m.index + 2);
    out += m[1];
    pos = m.index + 2;
  }
  out += text.slice(pos);
  for (; pos < text.length; pos++) { starts.push(pos); ends.push(pos + 1); }
  return { text: out, starts, ends };
}
