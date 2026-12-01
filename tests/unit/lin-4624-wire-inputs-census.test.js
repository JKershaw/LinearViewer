// LIN-4624 (R1 of LIN-4617): no input can skip the inbound-names table. LIN-4627 (R4): the old wire names (every `oldName`
// in lib/retired-wire-names.js `RETIRED_NAMES`, read from there) are retired: that table refuses each one 422 before a
// route reads the body, so no route or module reads an old name off a body or query. This census fails on any such read
// in tracked code: a property read (`body.sessionId`, `req.body.run`, `req.query.<old step name>`), or a destructure from a body or
// query that names one. An assignment (`query.sessionId = x`) is not a read and is not counted. A new input reads only the
// new names; the allowlist below holds only reads that are not wire inputs, each with its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
import { RENAMED, RETIRED_NAMES } from '../../lib/retired-wire-names.js';

const OLD = [...new Set(RETIRED_NAMES.map((r) => r.oldName))];
/** The old step and run-group names, from the code-side glossary (the samples below plant them). */
const [OLD_STEP, OLD_GROUP] = ['stepId', 'runId'].map((n) => Object.keys(RENAMED).find((old) => RENAMED[old] === n));
const OWNER = 'lib/retired-wire-names.js';

/** Reads that are not wire inputs, by file and name. Each is matched exactly once, or the census fails as stale. */
const ALLOWED = [
  { file: 'routes/test.js', name: 'sessionId', why: 'test-only seam (/test/clear-session-summary-cache): a cache key a test passes, never a production input' },
  { file: 'routes/task-chat.js', name: 'run', why: "a run-scoped chat's `?run=<dispatch id>` (LIN-3254): a run, which keeps its name in the new vocabulary; not the records layer's \"run\" field" }
];

const tracked = () => execFileSync('git', ['ls-files', '--', 'lib', 'routes', 'server.js'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));

const NAMES = OLD.join('|');
// A property read off a body (any receiver: `body`, `req.body`, `st.body`) or a request query, never an assignment.
const BODY_READ = new RegExp(`\\bbody\\??\\.(${NAMES})\\b(?!\\s*=(?!=))`, 'g');
const QUERY_READ = new RegExp(`\\breq\\.query\\??\\.(${NAMES})\\b(?!\\s*=(?!=))`, 'g');
// In a route file, a bare `query` is the request's query.
const ROUTE_QUERY_READ = new RegExp(`(?<![.\\w])query\\??\\.(${NAMES})\\b(?!\\s*=(?!=))`, 'g');
// A destructure from a body or query: `const { a, sessionId } = req.body`, `= body`, `= query`, `= bodyOf(req)`.
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*(?:(?:req|st|run\.req|ctx\.req)\.)?(?:body|query)\b(?!\s*\.)|\{([^{}]*)\}\s*=\s*bodyOf\(/g;

const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const stripComments = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));

/** The names a destructure binds from its source (the key before a `:` rename or `=` default). */
const destructuredKeys = (inner) => inner.split(',').map((part) => part.trim().replace(/^\.\.\./, '').split(/[:=]/)[0].trim()).filter(Boolean);

/** Every read of an old wire name off a body or query in `text`, as {file, line, name, how}. */
export function oldNameReads(file, text) {
  const code = stripComments(text);
  const hits = [];
  const scan = (re, how) => {
    for (const m of code.matchAll(re)) hits.push({ file, line: lineOf(code, m.index), name: m[1], how });
  };
  scan(BODY_READ, 'body read');
  scan(QUERY_READ, 'query read');
  if (file.startsWith('routes/')) scan(ROUTE_QUERY_READ, 'query read');
  for (const m of code.matchAll(DESTRUCTURE)) {
    for (const key of destructuredKeys(m[1] ?? m[2])) {
      if (OLD.includes(key)) hits.push({ file, line: lineOf(code, m.index), name: key, how: 'destructure' });
    }
  }
  // A route-file query read also matches QUERY_READ when written `req.query.x`; keep one per place.
  const seen = new Set();
  return hits.filter((h) => { const k = `${h.file}:${h.line}:${h.name}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

test('LIN-4624/LIN-4627: no tracked route or module reads a retired wire name off a body or query', () => {
  const hits = tracked().filter((f) => f !== OWNER).flatMap((f) => oldNameReads(f, readFileSync(join(ROOT, f), 'utf8')));
  const allowedUse = new Map(ALLOWED.map((a) => [`${a.file}|${a.name}`, 0]));
  const offending = [];
  for (const h of hits) {
    const key = `${h.file}|${h.name}`;
    if (allowedUse.has(key)) allowedUse.set(key, allowedUse.get(key) + 1);
    else offending.push(`${h.file}:${h.line} ${h.how} of "${h.name}"`);
  }
  assert.deepEqual(offending, [], 'read the new name; the retired one is refused 422 by lib/retired-wire-names.js:\n' + offending.join('\n'));
  for (const [key, count] of allowedUse) assert.equal(count, 1, `allowlist entry ${key} matched ${count} reads (stale or widened)`);
});

test('LIN-4624: the census sees each shape of read it is meant to catch, and not an assignment', () => {
  const sample = [
    "const a = req.body.sessionId;",
    "const b = body?.run;",
    `if (body.${OLD_STEP}) x();`,
    `const c = req.query.${OLD_GROUP};`,
    "const { prompt, sessionId } = req.body;",
    `const {\n  message,\n  ${OLD_STEP},\n} = body;`,
    "const { mode, run: named } = st.body;",
    "const { sessionId = null } = bodyOf(req);",
    "query.sessionId = reportsTo;",
    "// body.sessionId in a comment",
    "const { reportsTo } = body;",
    "const d = body.reportsTo;"
  ].join('\n');
  const found = oldNameReads('lib/sample.js', sample).map((h) => `${h.line}:${h.name}:${h.how}`);
  assert.deepEqual(found, [
    '1:sessionId:body read', '2:run:body read', `3:${OLD_STEP}:body read`, `4:${OLD_GROUP}:query read`,
    '5:sessionId:destructure', `6:${OLD_STEP}:destructure`, '10:run:destructure', '11:sessionId:destructure'
  ]);
  assert.deepEqual(oldNameReads('routes/sample.js', 'const e = query.sessionId;').map((h) => h.name), ['sessionId']);
  assert.deepEqual(oldNameReads('lib/sample.js', 'const e = query.sessionId;'), [], 'in lib/, a bare `query` is a store filter');
});
