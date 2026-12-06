// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032): two censuses that keep the workspace you are in named one way, and made
 * current in one place.
 *
 * 1. The frame owns workspace identity (witness 6). The frame names the workspace from the request (its name, else its
 *    urlKey: `workspaceLabel`), so no caller hands it a name: no `renderFrame(` call passes `workspaceName` (an object
 *    spread into the call counts), `renderFrame` takes none, and nothing that draws a page falls back to the word
 *    "Workspace" (lib/components/frame.js, lib/render*.js, routes/, server.js). Four spellings of the fallback grew
 *    from callers each choosing their own (`workspace.name || 'Workspace'`, `workspace.name || organizationName`,
 *    `active?.name || urlKey || 'Workspace'`, none at all).
 *
 * 2. Opening a workspace makes it current in one place (witness 7). `makeWorkspaceCurrent` (lib/session-codec.js:
 *    sessions change only through the codec) is the one write of `activeWorkspaceId` for an opened workspace, called by
 *    server.js's `workspaceFromUrl` on an HTML page navigation, the predicate `isPageNavigation` that the restore's
 *    `reconcileMiddleware` asks too. Every other write of `session.activeWorkspaceId` is a first open (sign-in, add), a
 *    repoint after a removal, or a test seam, and is pinned here by file and count: a new one fails until it is argued.
 *
 * 3. The session fields the codec owns (beat 4). Sessions change only through lib/session-codec.js, and the plain
 *    (not secret) fields it names are pinned here by constant and spelling: `workspacesReconciledAt`, `accountEmail`,
 *    and, since beat 4, `reconnectLines` (the account's edge-held Reconnect lines for the workspace menu). A new field
 *    fails until it is added here, and `reconnectLines` is written by the codec alone: no other production file spells
 *    it or assigns through `RECONNECT_LINES_FIELD`.
 *
 * The scan is the tracked tree plus untracked, not-ignored files (`git ls-files --cached --others --exclude-standard`),
 * so a new file counts before `git add`. Comment lines are skipped.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-workspace-identity-census.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sessionCodec from '../../lib/session-codec.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CODE = /\.(m?js|cjs)$/;

function productionFiles() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'lib', 'routes', 'server.js'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(f => CODE.test(f));
}

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** The source with comment lines (`//`, ` *`, `/*`) blanked, line numbers kept. */
function codeOf(source) {
  return source.split('\n').map(line => (/^\s*(\/\/|\*|\/\*)/.test(line) ? '' : line)).join('\n');
}

/**
 * From `open` (the index of an opening bracket) to its matching close. Skips quoted strings, and reads template
 * literals with their `${...}` holes (a page's body is a template holding templates), so brackets inside text never count.
 */
function balanced(source, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' };
  const stack = [];
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    const top = stack[stack.length - 1];
    if (top === '`') {
      if (ch === '\\') i++;
      else if (ch === '`') stack.pop();
      else if (ch === '$' && source[i + 1] === '{') { stack.push('${'); i++; }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === '\\') i++;
      continue;
    }
    if (ch === '`') { stack.push('`'); continue; }
    if (pairs[ch]) { stack.push(pairs[ch]); continue; }
    if (ch === '}' && top === '${') { stack.pop(); continue; }
    if (ch === top) {
      stack.pop();
      if (!stack.length) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced from ${open}`);
}

/** Every `renderFrame(` call in production code outside the frame: its argument text, with any spread object's literal. */
function renderFrameCalls() {
  const calls = [];
  for (const rel of productionFiles()) {
    if (rel === 'lib/components/frame.js') continue;
    const source = codeOf(read(rel));
    let at = source.indexOf('renderFrame(');
    while (at >= 0) {
      if (!/[\w.]/.test(source[at - 1] || '')) {
        let args = balanced(source, at + 'renderFrame'.length);
        // `renderFrame({ ...frame, ... })`: the spread object's own literal counts as part of the call.
        for (const [, name] of args.matchAll(/\.\.\.(\w+)/g)) {
          const decl = source.search(new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*\\{`));
          if (decl >= 0) args += balanced(source, source.indexOf('{', decl));
        }
        calls.push({ rel, line: source.slice(0, at).split('\n').length, args });
      }
      at = source.indexOf('renderFrame(', at + 1);
    }
  }
  return calls;
}

/**
 * A hand-written label for a workspace: `<x>.name || <y>.urlKey` / `.name || urlKey`. A name of only spaces counts as
 * none under workspaceLabel (its trim) and not under this spelling, so the same workspace read blank here and as its
 * urlKey there (LIN-4736 close-out). The one allowed spelling is the stored session entry's own name (the entry, not
 * a label): lib/workspace.js, the line that builds `{ id, urlKey, provider, name }` for upsertWorkspace.
 */
const HAND_LABEL = /\.name\s*\|\|\s*[\w.?]*urlKey\b/;
const HAND_LABEL_ALLOWED = (rel, line) => rel === 'lib/workspace-lookup.js'
  || (rel === 'lib/workspace.js' && /provider: normalizeProvider\(workspace\), name: workspace\.name \|\| workspace\.urlKey/.test(line));

function handLabelHits(files) {
  const hits = [];
  for (const [rel, text] of Object.entries(files)) {
    codeOf(text).split('\n').forEach((line, i) => { if (HAND_LABEL.test(line) && !HAND_LABEL_ALLOWED(rel, line)) hits.push(`${rel}:${i + 1}`); });
  }
  return hits;
}

describe('LIN-4736 census: one spelling of a workspace\'s label', () => {
  test('no production file spells name-else-urlKey by hand; it is workspaceLabel (lib/workspace-lookup.js)', () => {
    const files = Object.fromEntries(productionFiles().map(rel => [rel, read(rel)]));
    assert.deepEqual(handLabelHits(files), [], 'name a workspace by workspaceLabel(x) (trimmed name, else urlKey), not `x.name || x.urlKey`');
  });

  test('a planted hand-written label is seen, each form; workspaceLabel and the stored entry pass', () => {
    const planted = {
      'lib/a.js': 'const n = ws.name || ws.urlKey;',
      'lib/b.js': 'const n = w.name || urlKey;',
      'routes/c.js': 'const n = entry?.name || entry?.urlKey;',
      'lib/workspace-lookup.js': 'return name || workspace?.urlKey || urlKey || \'\';',
      'lib/workspace.js': 'const entry = { id: workspace.id, urlKey: workspace.urlKey, provider: normalizeProvider(workspace), name: workspace.name || workspace.urlKey };',
      'lib/d.js': '// ws.name || ws.urlKey',
    };
    assert.deepEqual(handLabelHits(planted), ['lib/a.js:1', 'lib/b.js:1', 'routes/c.js:1']);
  });
});

describe('LIN-4759 census 1: the frame owns workspace identity; callers never pass a name', () => {
  test('the census sees every page: at least the 29 renderFrame( callers counted at HEAD 650e97b27', () => {
    assert.ok(renderFrameCalls().length >= 29, `found ${renderFrameCalls().length} calls`);
  });

  test('no renderFrame( caller passes workspaceName', () => {
    const passing = renderFrameCalls().filter(c => /\bworkspaceName\b/.test(c.args)).map(c => `${c.rel}:${c.line}`);
    assert.deepEqual(passing, [], `the frame names the workspace from the request; drop workspaceName at: ${passing.join(', ')}`);
  });

  test('renderFrame takes no workspaceName', () => {
    const source = codeOf(read('lib/components/frame.js'));
    const start = source.indexOf('export function renderFrame(');
    assert.ok(start >= 0, 'lib/components/frame.js exports renderFrame');
    const params = balanced(source, start + 'export function renderFrame'.length);
    assert.doesNotMatch(params, /\bworkspaceName\b/);
  });

  test('nothing that draws a page falls back to the word "Workspace" for a workspace\'s name', () => {
    const FALLBACK = /(?:\|\||\?\?|=)\s*(['"`])Workspace\1/;
    const scope = productionFiles().filter(rel => rel === 'lib/components/frame.js' || /^lib\/render[^/]*\.js$/.test(rel) || rel.startsWith('routes/') || rel === 'server.js');
    const hits = [];
    for (const rel of scope) {
      codeOf(read(rel)).split('\n').forEach((line, i) => { if (FALLBACK.test(line)) hits.push(`${rel}:${i + 1}`); });
    }
    assert.deepEqual(hits, [], `name a workspace by workspaceLabel (its name, else its urlKey), never "Workspace": ${hits.join(', ')}`);
  });
});

/**
 * The writes of `session.activeWorkspaceId` that are not "opening a workspace", by file, with how many each holds.
 * `makeWorkspaceCurrent` itself lives in lib/session-codec.js and is not listed: the codec is the one place.
 */
const OTHER_WRITES = Object.freeze({
  'lib/account-workspace-restore.js': { count: 1, why: 'reconcile: a session with workspaces and no active one gets its first' },
  'lib/github-install-flow.js': { count: 3, why: 'first open: GitHub install sign-in and add' },
  'lib/local-sign-in.js': { count: 1, why: 'first open: the automatic local sign-in, only when none is active' },
  'lib/pat-session.js': { count: 1, why: 'first open: the PAT dev session' },
  'lib/workspace.js': { count: 2, why: 'repoint after a removal, and resync a stale pointer to the first workspace' },
  'routes/account-merge.js': { count: 1, why: 'first open: the workspace a merge confirm signed in with' },
  'routes/auth.js': { count: 1, why: 'first open: Linear sign-in and add' },
  'routes/email-auth.js': { count: 1, why: 'first open: an email sign-in lands on its first workspace' },
  'routes/jira-auth.js': { count: 2, why: 'first open: Jira sign-in and add' },
  'routes/test.js': { count: 5, why: 'test seams: seeded sessions (never mounted in production)' },
  'routes/workspace.js': { count: 2, why: 'first open: POST /workspace/new, and its rollback on a failed save' },
});

const ACTIVE_WRITE = /\bsession\??\.activeWorkspaceId\s*=(?!=)/;

describe('LIN-4759 census 2: opening a workspace makes it current in one place', () => {
  test('lib/session-codec.js exports makeWorkspaceCurrent, the one write for an opened workspace', () => {
    assert.match(read('lib/session-codec.js'), /export function makeWorkspaceCurrent\(/);
  });

  test('server.js\'s workspaceFromUrl makes the opened workspace current through it, on a page navigation only', () => {
    const source = codeOf(read('server.js'));
    const start = source.indexOf('function workspaceFromUrl(');
    assert.ok(start >= 0, 'server.js declares workspaceFromUrl');
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    assert.match(body, /\bmakeWorkspaceCurrent\(/, 'workspaceFromUrl calls makeWorkspaceCurrent');
    assert.match(body, /\bisPageNavigation\(/, 'workspaceFromUrl asks isPageNavigation');
    assert.doesNotMatch(body, /activeWorkspaceId\s*=(?!=)/, 'workspaceFromUrl writes no activeWorkspaceId itself');
  });

  test('the restore\'s reconcileMiddleware asks the same isPageNavigation predicate', () => {
    const source = codeOf(read('lib/account-workspace-restore.js'));
    const start = source.indexOf('function reconcileMiddleware(');
    assert.ok(start >= 0);
    assert.match(balanced(source, source.indexOf('{', start)), /\bisPageNavigation\(/);
  });

  test('every other write of session.activeWorkspaceId is a pinned first open, repoint or test seam', () => {
    const found = {};
    for (const rel of productionFiles()) {
      if (rel === 'lib/session-codec.js') continue;
      const n = codeOf(read(rel)).split('\n').filter(line => ACTIVE_WRITE.test(line)).length;
      if (n) found[rel] = n;
    }
    const pinned = Object.fromEntries(Object.entries(OTHER_WRITES).map(([rel, { count }]) => [rel, count]));
    assert.deepEqual(found, pinned, 'a new write of session.activeWorkspaceId for an opened workspace goes through makeWorkspaceCurrent (lib/session-codec.js); any other new write is argued in OTHER_WRITES');
  });
});

/**
 * The plain session fields lib/session-codec.js names, by exported constant: `*_FIELD` and `*_STAMP` exports that hold a
 * string. A field is added here on purpose, with why; the secret fields are SESSION_SECRET_FIELDS (LIN-4662).
 */
const CODEC_SESSION_FIELDS = Object.freeze({
  WORKSPACE_RECONCILE_STAMP: { field: 'workspacesReconciledAt', why: 'LIN-4701: when the workspace list was last reconciled' },
  ACCOUNT_EMAIL_FIELD: { field: 'accountEmail', why: 'LIN-4701: the band\'s signed-in email' },
  RECONNECT_LINES_FIELD: { field: 'reconnectLines', why: 'LIN-4759: the account\'s edge-held Reconnect lines, for the workspace menu' },
});

/** Hits of the reconnect field outside the codec, in `{path: source}`: a spelling of it, or a write through its constant. */
function reconnectFieldHits(files) {
  const hits = [];
  for (const [rel, text] of Object.entries(files)) {
    if (rel === 'lib/session-codec.js') continue;
    codeOf(text).split('\n').forEach((line, i) => {
      if (/['"`]reconnectLines['"`]|\.reconnectLines\b/.test(line) || /\[\s*RECONNECT_LINES_FIELD\s*\]\s*=(?!=)/.test(line)) hits.push(`${rel}:${i + 1}`);
    });
  }
  return hits;
}

describe('LIN-4759 census 3: the session fields the codec owns', () => {
  test('the codec names exactly the pinned plain session fields', () => {
    const found = Object.fromEntries(Object.entries(sessionCodec)
      .filter(([name, value]) => /_(FIELD|STAMP)$/.test(name) && typeof value === 'string'));
    const pinned = Object.fromEntries(Object.entries(CODEC_SESSION_FIELDS).map(([name, { field }]) => [name, field]));
    assert.deepEqual(found, pinned, 'a new session field is added to CODEC_SESSION_FIELDS on purpose, with why');
  });

  test('reconnectLines is written by the codec alone', () => {
    const files = Object.fromEntries(productionFiles().map(rel => [rel, read(rel)]));
    assert.deepEqual(reconnectFieldHits(files), [], 'write the edge-held Reconnect lines through writeReconnectLines / clearReconnectLine (lib/session-codec.js)');
  });

  test('a planted write of it outside the codec is seen, each form; the codec\'s own lines pass', () => {
    const planted = {
      'lib/a.js': "session.reconnectLines = [];",
      'lib/b.js': "req.session['reconnectLines'] = lines;",
      'routes/c.js': "req.session[RECONNECT_LINES_FIELD] = [];",
      'lib/session-codec.js': "export const RECONNECT_LINES_FIELD = 'reconnectLines';\n  session[RECONNECT_LINES_FIELD] = capped;",
      'lib/d.js': "const lines = reconnectLinesOf(session); // reconnectLines\nif (session[RECONNECT_LINES_FIELD] === x) {}",
    };
    assert.deepEqual(reconnectFieldHits(planted), ['lib/a.js:1', 'lib/b.js:1', 'routes/c.js:1']);
  });
});
