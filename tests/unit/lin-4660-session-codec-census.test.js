// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4660 (LIN-1522 piece 2, plan D5, witness W2): every read and every write of a `sessions` row goes through the
 * session codec (lib/session-codec.js). Session secrets are encrypted there, in one place (LIN-4662): a raw reader
 * would see ciphertext, and a raw writer would store plaintext in a row the codec treats as dead.
 *
 * The scan is the tracked tree plus untracked, not-ignored files (`git ls-files --cached --others --exclude-standard`),
 * so a new file counts before and after `git add` (docs/areas/platform-and-plumbing.md, the shipped-sources lesson).
 * It reads production code only: lib/, routes/, server.js and scripts/ (minus recorded eval fixtures). Comment lines
 * are not code and are skipped.
 *
 * Rules, each with a planted-mutation proof below:
 *   1. No `sessionsCollection.<anything>` outside the allow-list: a read or write on the collection handle is the
 *      codec's job (`readSessionRows`, `readSessionRow`, `writeSessionRow`, `writeSessionContent`).
 *   2. `collection('sessions')` only as the direct first argument of a codec function, or bound to a variable named
 *      `sessionsCollection` (whose every use rule 1 then sees). Anything else is an alias rule 1 could not see.
 *   3. server.js hands the collection to another module under another name only where this file lists the
 *      receiver: `MongoSessionStore` (`collection`) and the /kpis stats (`sessions`, expiry by projection).
 *   4. Those receivers stay inside their lane: lib/session-store.js touches its collection only to delete or to set
 *      `expires` (its get and set are the codec's), and lib/kpi-stats.js reads sessions only by an expiry projection.
 *   5. No database filter on a stored secret (`credentials.token`, `refreshToken`, `openRouterApiKey`, or any dotted
 *      path to a secret). Piece 3 (LIN-4661) deleted piece 1's stampless rule, the one exception there was; what it
 *      allows instead is the one declaration per store of the path an envelope is bound to (SECRET_PATH_CONSTANTS).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SCAN_ROOTS = ['lib', 'routes', 'server.js', 'scripts'];
const EXCLUDED = ['scripts/eval/fixtures/'];
const CODE = /\.(m?js|cjs)$/;

/**
 * The codec's functions: the only calls that may take the raw collection. LIN-4686 adds `liveSessionAccountIds`, a reader
 * that reads through `readSessionRows` (lib/session-codec.js) and hands back account ids only.
 */
const CODEC_FUNCTIONS = ['readSessionRows', 'readSessionRow', 'writeSessionRow', 'writeSessionContent', 'liveSessionAccountIds'];

/** Files that may touch the sessions collection directly, each with the reason it never reads or writes a secret. */
export const ALLOW = Object.freeze({
  'lib/session-codec.js': 'the codec itself: the one place a session row is read or written',
  'lib/account-erasure.js': 'reads ids, urlKeys and expiry by projection and deletes by filter; it must never decode a session (plan D5)',
  'scripts/dry-run-urlkey-duplicates.mjs': 'operator diagnostic: reads urlKeys and ids by projection and counts string-encoded rows; no token field',
  'scripts/dry-run-workspace-ownership.mjs': 'operator diagnostic: reads ids and urlKeys by projection and counts string-encoded rows; no token field',
  'scripts/scan-same-kind-sources-lin3332.mjs': 'operator diagnostic: reads binding providers, scopes and urlKeys for shape conflicts; no token field',
  'scripts/scan-secondary-binding-shapes-lin3790.mjs': 'operator diagnostic: classifies secondary bindings by shape (connectionId or not); no token field',
  // LIN-4751: the owner backfill's tests moved beside the workshop module from tests/unit/, which this scan does not read.
  // They are tests, not production code: each seeds one raw session row of canary strings into a throwaway data dir to
  // prove the backfill and its dry run never print a session secret. Out of every release.
  'scripts/owner-backfill.test.mjs': 'a test (LIN-3142, moved by LIN-4751): seeds a raw session row of canaries in a temp data dir to prove the backfill prints no session secret',
  'scripts/owner-backfill-script.test.mjs': 'a test (LIN-3142, moved by LIN-4751): seeds a raw session row of canaries in a temp data dir to prove the dry run prints no session secret',
});

/** server.js hand-offs of the collection under another key, each to a receiver rule 4 keeps in its lane. */
export const HANDOFFS = Object.freeze({
  collection: 'lib/session-store.js (MongoSessionStore): get/set through the codec, destroy/touch/cleanup write no session',
  sessions: 'lib/kpi-stats.js (collectKpiStats): reads `expires` by projection only',
});

/**
 * Piece 1's stampless compare (LIN-4659) was the only place a filter could name a secret; piece 3 (LIN-4661) deleted
 * it, so no helper is allowed one any more. Kept as the place a future exception would be argued, empty.
 */
export const SECRET_FILTER_HELPERS = Object.freeze({});

/**
 * LIN-4661: the one line per store that declares the path an envelope is bound to (lib/credential-envelope.js: the
 * associated data, and the `$set`/`$unset` key a write uses). Exactly `[export ]const NAME = '<path>';` is allowed;
 * the same path on any other line of the file is still a hit. The stores' filters match a revision stamp only.
 */
export const SECRET_PATH_CONSTANTS = Object.freeze({
  'lib/connection-store.js': 'CONNECTION_TOKEN_PATH',
  'lib/user-preferences.js': 'OPENROUTER_KEY_FIELD',
});

const SECRET_FILTERS = [
  { rule: 'credentials.token path', re: /['"]credentials\.token['"]/ },
  { rule: 'dotted secret path', re: /['"][\w.]*\.(?:refreshToken|accessToken|apiToken|openRouterApiKey)['"]/ },
  { rule: 'refreshToken compare', re: /\brefreshToken\s*:\s*(?:expected|copied|spent|observed)\b/ },
  // An object literal led by a secret key; a destructuring (`const { refreshToken: _omit, ...rest } = c`) is not one.
  { rule: 'filter led by a secret', re: /(?<!\b(?:const|let|var)\s*)\{\s*(?:stamp\s*:\s*null\s*,\s*)?(?:refreshToken|openRouterApiKey)\s*:/ },
];

const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

/** `[startLine, endLine]` (1-based, inclusive) of a top-level `function name(` body, or null. */
function functionRange(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^(export )?(async )?function ${name}\\(`).test(l));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return end < 0 ? null : [start + 1, end + 1];
}

/**
 * Every violation in the given files: `[{file, line, rule}]`. Pure over the file text, so the planted-mutation tests
 * run it over synthetic files.
 */
export function findViolations(files) {
  const hits = [];
  for (const [file, text] of Object.entries(files)) {
    if (EXCLUDED.some((p) => file.startsWith(p))) continue;
    const lines = text.split('\n');
    const allowed = Object.hasOwn(ALLOW, file);
    const helper = SECRET_FILTER_HELPERS[file];
    const helperRange = helper ? functionRange(text, helper) : null;
    const pathConstant = SECRET_PATH_CONSTANTS[file];
    const pathDeclaration = pathConstant ? new RegExp(`^(?:export )?const ${pathConstant} = '[\\w.]+';$`) : null;
    lines.forEach((line, i) => {
      const n = i + 1;
      if (isComment(line)) return;
      const hit = (rule) => hits.push({ file, line: n, rule });

      if (!allowed) {
        // Rule 1.
        if (/\bsessionsCollection\s*\??\.\s*\w/.test(line)) hit('raw sessionsCollection access');
        // Rule 2.
        for (const m of line.matchAll(/collection\(\s*['"]sessions['"]\s*\)/g)) {
          const before = line.slice(0, m.index);
          const boundToHandle = /\b(?:const|let|var)\s+sessionsCollection\s*=\s*[\w.]*$/.test(before);
          const codecArg = new RegExp(`\\b(?:${CODEC_FUNCTIONS.join('|')})\\(\\s*[\\w.]*$`).test(before);
          if (!boundToHandle && !codecArg) hit("collection('sessions') outside the codec");
        }
      }

      // Rule 3.
      if (file === 'server.js') {
        for (const m of line.matchAll(/\b(\w+)\s*:\s*sessionsCollection\b/g)) {
          if (m[1] !== 'sessionsCollection' && !Object.hasOwn(HANDOFFS, m[1])) hit(`unlisted hand-off as ${m[1]}`);
        }
      }

      // Rule 4.
      if (file === 'lib/session-store.js') {
        for (const m of line.matchAll(/\bthis\.collection\.(\w+)\(/g)) {
          const verb = m[1];
          if (verb === 'deleteOne' || verb === 'deleteMany') continue;
          if (verb === 'updateOne' && /\$set:\s*\{\s*expires\s*\}/.test(lines.slice(i, i + 4).join(' '))) continue;
          hit(`session-store raw ${verb}`);
        }
      }
      if (file === 'lib/kpi-stats.js') {
        for (const m of line.matchAll(/\bsessions\.(\w+)\(/g)) {
          if (!(m[1] === 'find' && /sessions\.find\(\{\},\s*\{\s*projection:\s*\{\s*expires:\s*1\s*\}\s*\}\)/.test(line))) hit(`kpi-stats raw sessions.${m[1]}`);
        }
      }

      // Rule 5.
      const inHelper = helperRange && n >= helperRange[0] && n <= helperRange[1];
      if (!inHelper && !(pathDeclaration && pathDeclaration.test(line))) {
        for (const { rule, re } of SECRET_FILTERS) if (re.test(line)) hit(`secret filter: ${rule}`);
      }
    });
  }
  return hits;
}

function scannedFiles() {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SCAN_ROOTS], { cwd: ROOT, encoding: 'utf8' });
  return [...new Set(out.split('\n').filter((f) => f && CODE.test(f) && !EXCLUDED.some((p) => f.startsWith(p))))].sort();
}
const readAll = (files) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

describe('LIN-4660 W2: every session row read and write goes through the session codec', () => {
  test('no read or write of the sessions collection outside the seam, and no database filter on a secret', () => {
    const hits = findViolations(readAll(scannedFiles()));
    assert.deepStrictEqual(hits, [], `outside the session codec:\n${hits.map((h) => `  ${h.file}:${h.line} ${h.rule}`).join('\n')}`);
  });

  test('the scan reads the seam, its writers and its eleven readers', () => {
    const files = scannedFiles();
    for (const f of [
      'lib/session-codec.js', 'lib/session-store.js', 'server.js', 'scripts/revert-connection-backed.js',
      'lib/workspace-title-resolver.js', 'lib/credential-invariant-sweep.js', 'lib/observer-sweep.js', 'lib/observer-pass.js',
      'lib/close-out-merges.js', 'lib/ci-wake-sweep.js', 'lib/openrouter-key-resolver.js',
      'lib/workspace-token-resolver.js', 'lib/workspace-token-refresh.js', 'lib/kpi-stats.js',
      'scripts/scan-mis-mirrored-workspaces-lin1981.js',
    ]) assert.ok(files.includes(f), `${f} is scanned`);
    assert.ok(!files.some((f) => f.startsWith('scripts/eval/fixtures/')), 'recorded eval fixtures are not scanned');
  });

  test('the readers and writers call the codec (the census proves absence; this proves the move)', () => {
    const all = readAll(scannedFiles());
    for (const f of ['lib/workspace-title-resolver.js', 'lib/credential-invariant-sweep.js', 'lib/observer-sweep.js', 'lib/observer-pass.js',
      'lib/close-out-merges.js', 'lib/ci-wake-sweep.js', 'lib/openrouter-key-resolver.js', 'scripts/scan-mis-mirrored-workspaces-lin1981.js']) {
      assert.match(all[f], /\breadSessionRows\(/, `${f} reads through readSessionRows`);
    }
    assert.equal(all['server.js'].match(/\breadSessionRows\(sessionsCollection/g)?.length, 2, 'server.js: resolveWorkspaceAccess and its suspect-refresh loadSessions');
    assert.match(all['server.js'], /function persistSessionRow\(sid, session\) \{\n\s*return writeSessionContent\(sessionsCollection, sid, session\);\n\}/);
    assert.match(all['lib/session-store.js'], /readSessionRow\(this\.collection, sid\)/);
    assert.match(all['lib/session-store.js'], /writeSessionRow\(this\.collection, sid, session, \{ expires \}\)/);
    assert.match(all['scripts/revert-connection-backed.js'], /readSessionRows\(sessionsCollection/);
    assert.match(all['scripts/revert-connection-backed.js'], /writeSessionContent\(sessionsCollection, row\._id, next\)/);
  });

  test('every allowance is scanned, still touches the collection, and says why', () => {
    const all = readAll(scannedFiles());
    for (const [file, reason] of Object.entries(ALLOW)) {
      assert.ok(all[file] !== undefined, `${file} is allowed but not scanned`);
      const touches = file === 'lib/session-codec.js' ? /\bcollection\.(?:find|findOne|updateOne)\(/ : /sessionsCollection\.|collection\(['"]sessions['"]\)/;
      assert.match(all[file], touches, `${file} no longer touches the collection; drop its allowance`);
      assert.ok(reason.length > 20, `${file} needs a reason`);
    }
    for (const [file, name] of Object.entries(SECRET_FILTER_HELPERS)) {
      assert.ok(functionRange(all[file], name), `${file} still defines ${name}`);
    }
    for (const [file, name] of Object.entries(SECRET_PATH_CONSTANTS)) {
      assert.match(all[file], new RegExp(`^(?:export )?const ${name} = '`, 'm'), `${file} still declares ${name}`);
    }
    for (const key of Object.keys(HANDOFFS)) {
      assert.match(all['server.js'], new RegExp(`\\b${key}\\s*:\\s*sessionsCollection\\b`), `server.js still hands the collection off as ${key}`);
    }
  });

  test('planted violations are seen, one per rule; the codec\'s own forms pass', () => {
    const planted = {
      'lib/p1.js': 'const rows = await sessionsCollection.find({}).toArray();\n',
      'lib/p2.js': 'await sessionsCollection.updateOne({ _id: sid }, { $set: { session } });\n',
      'routes/p3.js': "const s = db.collection('sessions')\nawait s.find({}).toArray()\n",
      'scripts/p4.mjs': "await db.collection('sessions').findOne({ _id: sid })\n",
      'server.js': 'createThing({ store: sessionsCollection });\n',
      'lib/session-store.js': 'get(sid) {\n  this.collection.findOne({ _id: sid })\n}\nset(sid, session) {\n  this.collection.updateOne({ _id: sid }, { $set: { session, expires } })\n}\n',
      'lib/kpi-stats.js': 'sessions.find({}).toArray(),\n',
      'lib/p5.js': "await c.updateOne({ stamp: null, 'credentials.token': token }, next);\n",
      'lib/p6.js': 'await c.findOne({ _id: id, refreshToken: expected });\n',
      'lib/p7.js': "await c.find({ 'session.workspaces.accessToken': t });\n",
      'lib/p8.js': 'await prefs.findOne({ openRouterApiKey: key });\n',
      // LIN-4661: piece 1's stampless value compare is deleted; inside the old helper it is now a hit too.
      'lib/connection-store.js': "export function connectionExpectation(observed) {\n  return { stamp: null, 'credentials.token': observed.credentials.token };\n}\n",
      // The path-constant allowance covers its declaration only: the same path on another line is still a hit.
      'lib/user-preferences.js': "export const OPENROUTER_KEY_FIELD = 'preferences.openRouterApiKey';\nawait c.findOne({ 'preferences.openRouterApiKey': key });\n",
    };
    assert.deepStrictEqual(findViolations(planted).map((h) => `${h.file}:${h.line} ${h.rule}`).sort(), [
      'lib/connection-store.js:2 secret filter: credentials.token path',
      'lib/kpi-stats.js:1 kpi-stats raw sessions.find',
      'lib/p1.js:1 raw sessionsCollection access',
      'lib/p2.js:1 raw sessionsCollection access',
      'lib/p5.js:1 secret filter: credentials.token path',
      'lib/p6.js:1 secret filter: refreshToken compare',
      'lib/p7.js:1 secret filter: dotted secret path',
      'lib/p8.js:1 secret filter: filter led by a secret',
      'lib/session-store.js:2 session-store raw findOne',
      'lib/session-store.js:5 session-store raw updateOne',
      'lib/user-preferences.js:2 secret filter: dotted secret path',
      "routes/p3.js:1 collection('sessions') outside the codec",
      "scripts/p4.mjs:1 collection('sessions') outside the codec",
      'server.js:1 unlisted hand-off as store',
    ]);

    const clean = {
      'lib/q1.js': 'const rows = await readSessionRows(sessionsCollection, { now });\n',
      'scripts/q2.mjs': "const rows = await readSessionRows(db.collection('sessions'), { includeExpired: true })\nconst sessionsCollection = db.collection('sessions')\nawait writeSessionContent(sessionsCollection, row._id, next)\n",
      'server.js': 'const sessionStore = new MongoSessionStore({ collection: sessionsCollection });\ncollect({ sessions: sessionsCollection });\nf({ sessionsCollection });\n',
      'lib/session-store.js': 'touch() {\n  this.collection.updateOne(\n    { _id: sid },\n    { $set: { expires } }\n  )\n  this.collection.deleteOne({ _id: sid })\n}\n',
      'lib/kpi-stats.js': '    sessions.find({}, { projection: { expires: 1 } }).toArray(),\n',
      'lib/q4.js': 'const { refreshToken: _omit, ...rest } = credentials || {};\n',
      'lib/q3.js': '// sessionsCollection.find({}).toArray() in a comment is prose, not code\n * db.collection(\'sessions\').find() in a docblock too\n',
      'lib/connection-store.js': "export const CONNECTION_TOKEN_PATH = 'credentials.token';\nexport function connectionExpectation(observed) {\n  return { stamp: null };\n}\n",
    };
    assert.deepStrictEqual(findViolations(clean), []);
  });

  test('a planted raw read in a real reader\'s text is seen on the line it was added', () => {
    const real = readFileSync(join(ROOT, 'lib/ci-wake-sweep.js'), 'utf8');
    assert.deepStrictEqual(findViolations({ 'lib/ci-wake-sweep.js': real }), []);
    const hits = findViolations({ 'lib/ci-wake-sweep.js': `${real}\nconst rows = await sessionsCollection.find({}).toArray();\n` });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, real.split('\n').length + 1);
  });
});
