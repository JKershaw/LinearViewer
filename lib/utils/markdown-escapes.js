/**
 * The one spelling of CommonMark's backslash-escape rule (LIN-4676).
 *
 * A backslash before any ASCII punctuation character is an escape: a renderer shows the
 * character and drops the backslash. Two readers depend on it agreeing with the renderer:
 *   - the Jira ADF reader/writer (`lib/providers/jira/adf.js`), which escapes on read and
 *     unescapes on write so text round-trips;
 *   - the secret masker core (`secretRangesIn`, `lib/mask-secrets.js`), which scans a text
 *     with its escapes removed, as a reader of the rendered markdown sees it.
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
