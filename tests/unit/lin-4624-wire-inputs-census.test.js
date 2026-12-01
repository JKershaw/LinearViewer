// LIN-4624 (R1 of LIN-4617): no input can skip the inbound-names table. A request body or query that can carry an old
// wire name (`sessionId`, `run`, `rootItemId`, `sessionGroupId`) is read only after `acceptWireNames`
// (lib/wire-names.js) has brought it to the new names, so no route or module reads the old name off a body or query
// itself. This census fails on any such read in tracked code outside lib/wire-names.js: a property read
// (`body.sessionId`, `req.body.run`, `req.query.rootItemId`), or a destructure from a body or query that names one.
// An assignment (`query.sessionId = x`, building a Mongo filter on the stored field) is not a read and is not counted.
// A new input that needs an old name adds a row to INBOUND_NAMES and calls acceptWireNames first; it does not join the
// allowlist below, which holds only reads that are not wire inputs, each with its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const OLD = ['sessionId', 'run', 'rootItemId', 'sessionGroupId'];
const OWNER = 'lib/wire-names.js';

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

test('LIN-4624: no tracked route or module reads an old wire name off a body or query outside lib/wire-names.js', () => {
  const hits = tracked().filter((f) => f !== OWNER).flatMap((f) => oldNameReads(f, readFileSync(join(ROOT, f), 'utf8')));
  const allowedUse = new Map(ALLOWED.map((a) => [`${a.file}|${a.name}`, 0]));
  const offending = [];
  for (const h of hits) {
    const key = `${h.file}|${h.name}`;
    if (allowedUse.has(key)) allowedUse.set(key, allowedUse.get(key) + 1);
    else offending.push(`${h.file}:${h.line} ${h.how} of "${h.name}"`);
  }
  assert.deepEqual(offending, [], 'route these inputs through acceptWireNames (lib/wire-names.js) and read the new name:\n' + offending.join('\n'));
  for (const [key, count] of allowedUse) assert.equal(count, 1, `allowlist entry ${key} matched ${count} reads (stale or widened)`);
});

test('LIN-4624: the census sees each shape of read it is meant to catch, and not an assignment', () => {
  const sample = [
    "const a = req.body.sessionId;",
    "const b = body?.run;",
    "if (body.rootItemId) x();",
    "const c = req.query.sessionGroupId;",
    "const { prompt, sessionId } = req.body;",
    "const {\n  message,\n  rootItemId,\n} = body;",
    "const { mode, run: named } = st.body;",
    "const { sessionId = null } = bodyOf(req);",
    "query.sessionId = reportsTo;",
    "// body.sessionId in a comment",
    "const { reportsTo } = body;",
    "const d = body.reportsTo;"
  ].join('\n');
  const found = oldNameReads('lib/sample.js', sample).map((h) => `${h.line}:${h.name}:${h.how}`);
  assert.deepEqual(found, [
    '1:sessionId:body read', '2:run:body read', '3:rootItemId:body read', '4:sessionGroupId:query read',
    '5:sessionId:destructure', '6:rootItemId:destructure', '10:run:destructure', '11:sessionId:destructure'
  ]);
  assert.deepEqual(oldNameReads('routes/sample.js', 'const e = query.sessionId;').map((h) => h.name), ['sessionId']);
  assert.deepEqual(oldNameReads('lib/sample.js', 'const e = query.sessionId;'), [], 'in lib/, a bare `query` is a store filter');
});
