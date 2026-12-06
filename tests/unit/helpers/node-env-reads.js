// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4679: finds code READS of `NODE_ENV` in a JavaScript source, for the
 * deployment-mode guard (tests/unit/deployment-mode-guard.test.js).
 *
 * Comments and the text of string literals are masked first, so a message such
 * as 'refused when NODE_ENV=production' or a doc comment never counts. Template
 * literal `${…}` expressions stay code. What counts as a read:
 *   - property access: `process.env.NODE_ENV`, `env.NODE_ENV`, `env?.NODE_ENV`
 *     (an assignment `x.NODE_ENV = …` or `delete x.NODE_ENV` is a write, not a read);
 *   - a string literal that is exactly `NODE_ENV`: `env['NODE_ENV']`,
 *     `read(env, 'NODE_ENV')`, `env.get('NODE_ENV')`;
 *   - a destructure: `const { NODE_ENV } = env`, `{ NODE_ENV: mode } = env`.
 * An object-literal key (`{ ...process.env, NODE_ENV: 'test' }`) is a write.
 *
 * Regex literals are not parsed; no scanned file has a quote inside one that
 * shifts the masking (the guard's census would show it as a changed count).
 */

/**
 * @param {string} src
 * @returns {{ masked: string, strings: Array<{ start: number, end: number, value: string }> }}
 *   `masked` is `src` with comment and string-literal characters replaced by
 *   spaces (newlines kept, so offsets and line numbers hold); `strings` lists
 *   each plain string literal's span (quotes included) and value.
 */
export function maskSource(src) {
  const out = src.split('');
  const strings = [];
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  const templateDepth = []; // brace depth at which each open `${` returns to its template
  let braces = 0;
  let i = 0;
  const n = src.length;

  function scanTemplate(from) {
    // `from` is just after a backtick or a closing `}` of an interpolation.
    let j = from;
    while (j < n) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '`') { blank(from, j); return j + 1; }
      if (src[j] === '$' && src[j + 1] === '{') {
        blank(from, j);
        templateDepth.push(braces);
        braces++;
        return j + 2;
      }
      j++;
    }
    blank(from, n);
    return n;
  }

  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '\'' || c === '"') {
      let j = i + 1;
      let value = '';
      while (j < n && src[j] !== c && src[j] !== '\n') {
        if (src[j] === '\\') { value += src[j + 1]; j += 2; continue; }
        value += src[j];
        j++;
      }
      strings.push({ start: i, end: j + 1, value });
      blank(i + 1, j);
      i = j + 1;
    } else if (c === '`') {
      i = scanTemplate(i + 1);
    } else if (c === '{') {
      braces++;
      i++;
    } else if (c === '}') {
      braces--;
      if (templateDepth.length && templateDepth[templateDepth.length - 1] === braces) {
        templateDepth.pop();
        i = scanTemplate(i + 1);
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return { masked: out.join(''), strings };
}

function lineOf(src, offset) {
  let line = 1;
  for (let k = 0; k < offset; k++) if (src[k] === '\n') line++;
  return line;
}

/**
 * @param {string} src
 * @returns {Array<{ line: number, form: string, text: string }>} each read, with
 *   its 1-based line and that line's code (comments masked, strings kept)
 */
export function findNodeEnvReads(src) {
  const { masked, strings } = maskSource(src);
  // The line as code: comments gone, string text restored, so a comparison to
  // 'production' is still visible to the census rule.
  const codeChars = masked.split('');
  for (const s of strings) for (let k = s.start; k < s.end; k++) codeChars[k] = src[k];
  const codeLines = codeChars.join('').split('\n');
  const reads = [];
  const add = (offset, form) => {
    const line = lineOf(src, offset);
    reads.push({ line, form, text: codeLines[line - 1].trim() });
  };

  for (const m of masked.matchAll(/(\?\.|\.)\s*NODE_ENV\b/g)) {
    const after = masked.slice(m.index + m[0].length);
    if (/^\s*=(?!=)/.test(after)) continue; // assignment
    const before = masked.slice(Math.max(0, m.index - 80), m.index);
    if (/\bdelete\s+[\w$.?]*$/.test(before)) continue;
    add(m.index, 'property');
  }
  for (const s of strings) {
    if (s.value !== 'NODE_ENV') continue;
    const after = masked.slice(s.end);
    if (/^\s*\]\s*=(?!=)/.test(after)) continue; // env['NODE_ENV'] = …
    add(s.start, 'string');
  }
  // A pattern `{ …, NODE_ENV[: x][ = d], … } = source`: NODE_ENV is a binding
  // (after `{` or `,`), not an expression inside a default value.
  for (const m of masked.matchAll(/\{[^{}]*\}\s*=(?![=>])/g)) {
    const binding = /(?:^\{|,)\s*(?:\.\.\.)?\s*NODE_ENV\s*(?=[,}:=])/.exec(m[0]);
    if (binding) add(m.index + binding.index + binding[0].indexOf('NODE_ENV'), 'destructure');
  }
  return reads.sort((a, b) => a.line - b.line);
}
