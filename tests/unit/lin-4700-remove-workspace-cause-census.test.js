// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4700 (piece 1 of LIN-4652, D2 of plan-38a81de8): every drop of a session workspace names its cause.
 *
 * `removeWorkspace(session, workspaceId, cause)` (lib/workspace.js) takes `'removed'` (the person removed it; the
 * account-workspace edge is marked) or `'lost'` (its credential failed; the edge stays live). A drop that names
 * neither would leave the restore (LIN-4701) unable to tell a removal from a lost credential, so this census reads
 * every `removeWorkspace(` call in lib, routes and server.js and fails one whose arguments name neither cause as a
 * string literal. A computed cause is refused here too: the reader of a drop site must see its cause at the site.
 *
 * The function also throws on a missing or unknown cause at run time (the last test), so a call the census cannot
 * see (built by string, say) still cannot drop silently.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4700-remove-workspace-cause-census.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeWorkspace, WORKSPACE_DROP_CAUSES } from '../../lib/workspace.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function sourceFiles() {
  const out = [join(ROOT, 'server.js')];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(m?js)$/.test(name)) out.push(path);
    }
  };
  walk(join(ROOT, 'lib'));
  walk(join(ROOT, 'routes'));
  return out;
}

/**
 * Blank comments (keeping offsets and newlines) so a mention in prose, such as "BEFORE removeWorkspace() drops it",
 * is not read as a call. Strings are left alone; no source line builds a call inside a string.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

/**
 * Every `removeWorkspace(` call in `source`, with its argument text (balanced parentheses) and line. The definition
 * (`function removeWorkspace(`) is not a call.
 * @param {string} source
 * @returns {Array<{line: number, args: string}>}
 */
function removeWorkspaceCalls(source) {
  const code = stripComments(source);
  const calls = [];
  const re = /\bremoveWorkspace\(/g;
  let m;
  while ((m = re.exec(code))) {
    if (/function\s+$/.test(code.slice(Math.max(0, m.index - 20), m.index))) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
    }
    calls.push({ line: code.slice(0, m.index).split('\n').length, args: code.slice(m.index + m[0].length, i - 1) });
  }
  return calls;
}

/** The causes a call's arguments name as string literals. */
function namedCauses(args) {
  return WORKSPACE_DROP_CAUSES.filter((cause) => new RegExp(`(['"\`])${cause}\\1`).test(args));
}

describe('LIN-4700: removeWorkspace( names its cause at every call', () => {
  const files = sourceFiles();
  const calls = files.flatMap((path) =>
    removeWorkspaceCalls(readFileSync(path, 'utf8')).map((call) => ({ file: relative(ROOT, path), ...call }))
  );

  test('the census finds the drop sites it is about (so a broken scan cannot pass vacuously)', () => {
    const files = new Set(calls.map((c) => c.file));
    assert.ok(files.has('server.js'), 'server.js drops lost workspaces (ensureValidToken, handleWorkspaceRemoval)');
    assert.ok(files.has('routes/workspace.js'), 'routes/workspace.js drops removed workspaces (POST /workspace/:urlKey/remove)');
    assert.ok(calls.length >= 4, `expected at least the four known sites, found ${calls.length}`);
  });

  test('every call names exactly one of the causes', () => {
    const bad = calls.filter((c) => namedCauses(c.args).length !== 1);
    assert.deepEqual(
      bad.map((c) => `${c.file}:${c.line} removeWorkspace(${c.args})`),
      [],
      `each removeWorkspace( call must name its cause, ${WORKSPACE_DROP_CAUSES.map((c) => `'${c}'`).join(' or ')}: ` +
      "'removed' when the person removed the workspace (and the edge is marked, markRemovedForGroup), 'lost' when its " +
      'credential failed and the edge stays live (D2 of plan-38a81de8).'
    );
  });

  test('the remove route names removed on both arms; server.js names lost', () => {
    const route = calls.filter((c) => c.file === 'routes/workspace.js');
    assert.equal(route.length, 2, 'the ordinary arm and the last-workspace arm each go through removeWorkspace');
    for (const c of route) assert.deepEqual(namedCauses(c.args), ['removed'], `routes/workspace.js:${c.line}`);
    const server = calls.filter((c) => c.file === 'server.js');
    assert.equal(server.length, 2, 'ensureValidToken and handleWorkspaceRemoval');
    for (const c of server) assert.deepEqual(namedCauses(c.args), ['lost'], `server.js:${c.line}`);
  });

  test('the scan itself refuses a call with no cause, an unknown cause or a computed one', () => {
    const scan = (src) => removeWorkspaceCalls(src).map((c) => namedCauses(c.args).length === 1);
    assert.deepEqual(scan('removeWorkspace(session, ws.id)'), [false]);
    assert.deepEqual(scan("removeWorkspace(session, ws.id, 'gone')"), [false]);
    assert.deepEqual(scan('removeWorkspace(session, ws.id, why)'), [false]);
    assert.deepEqual(scan("removeWorkspace(session, find(a, b), 'lost')"), [true]);
    assert.deepEqual(scan("const n = removeWorkspace(\n  session,\n  id,\n  'removed'\n)"), [true]);
    assert.deepEqual(scan('// BEFORE removeWorkspace() drops it\n/* removeWorkspace(x) */'), [], 'prose is not a call');
    assert.deepEqual(scan('export function removeWorkspace(session, workspaceId, cause) {}'), [], 'the definition is not a call');
  });

  test('removeWorkspace throws on a missing or unknown cause, before touching the session', () => {
    const session = () => ({ workspaces: [{ id: 'a' }, { id: 'b' }], activeWorkspaceId: 'a' });
    for (const cause of [undefined, null, '', 'gone', 'REMOVED']) {
      const s = session();
      assert.throws(() => removeWorkspace(s, 'a', cause), /removeWorkspace needs its cause/);
      assert.deepEqual(s, session(), `the session is untouched for cause ${JSON.stringify(cause)}`);
    }
    for (const cause of WORKSPACE_DROP_CAUSES) {
      const s = session();
      assert.equal(removeWorkspace(s, 'a', cause), 1);
      assert.equal(s.activeWorkspaceId, 'b');
    }
  });
});
