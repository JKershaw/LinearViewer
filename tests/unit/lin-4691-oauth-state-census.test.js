// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4691 census: `lib/oauth-state.js` owns every read and write of the session's OAuth state — `oauthState` (the
 * nonce), `oauthStateAt` (its begin stamp) and `oauthIntent` — in production code (`routes/`, `lib/`, `server.js`).
 * A second reader is how the callbacks drifted apart before: one checked state after showing the provider's error,
 * one never cleared it on failure, none expired it. Comment lines are prose, not code, and are skipped.
 *
 * Also pinned: `rearmOAuthState` (the one way a consumed nonce comes back) has exactly one caller, the GitHub
 * first-time connect arm in `lib/github-install-flow.js`, and it runs after `provider.beginInstall` returned.
 *
 * The scan is the tracked tree plus untracked, not-ignored files, so a new file counts before `git add`.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCAN_ROOTS = ['lib', 'routes', 'server.js'];
const CODE = /\.(m?js|cjs)$/;
const FIELD = /\boauth(?:State|StateAt|Intent)\b/;

/** Files that may name the fields in code, each with its reason. */
export const ALLOW = Object.freeze({
  'lib/oauth-state.js': 'the module itself: the one place the fields are read or written',
});

const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

/** Every `{file, line}` naming a field in code outside the allow-list. Pure, so planted mutations run it too. */
export function findViolations(files) {
  const hits = [];
  for (const [file, text] of Object.entries(files)) {
    if (Object.hasOwn(ALLOW, file)) continue;
    text.split('\n').forEach((line, i) => {
      if (!isComment(line) && FIELD.test(line)) hits.push({ file, line: i + 1, text: line.trim() });
    });
  }
  return hits;
}

/** Every `{file, line}` calling `rearmOAuthState(` outside its definition. */
export function rearmCallers(files) {
  const calls = [];
  for (const [file, text] of Object.entries(files)) {
    text.split('\n').forEach((line, i) => {
      if (isComment(line)) return;
      if (/\brearmOAuthState\(/.test(line) && !/function rearmOAuthState\(/.test(line)) calls.push({ file, line: i + 1 });
    });
  }
  return calls;
}

function scannedFiles() {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SCAN_ROOTS], { cwd: ROOT, encoding: 'utf8' });
  return [...new Set(out.split('\n').filter((f) => f && CODE.test(f)))].sort();
}
const readAll = (files) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

describe('LIN-4691: lib/oauth-state.js owns the OAuth state', () => {
  test('no read or write of oauthState / oauthStateAt / oauthIntent in routes/, lib/ or server.js outside the module', () => {
    const hits = findViolations(readAll(scannedFiles()));
    assert.deepEqual(hits, [], `outside lib/oauth-state.js:\n${hits.map((h) => `  ${h.file}:${h.line} ${h.text}`).join('\n')}`);
  });

  test('the scan reads the three callbacks and the shared clears', () => {
    const files = scannedFiles();
    for (const f of ['routes/auth.js', 'routes/jira-auth.js', 'lib/github-install-flow.js', 'lib/account-session.js', 'lib/account-conflict.js', 'server.js', 'lib/oauth-state.js']) {
      assert.ok(files.includes(f), `${f} is scanned`);
    }
  });

  test('every allowance still names the fields and says why', () => {
    const all = readAll(scannedFiles());
    for (const [file, reason] of Object.entries(ALLOW)) {
      assert.match(all[file], FIELD, `${file} no longer touches the fields; drop its allowance`);
      assert.ok(reason.length > 20, `${file} needs a reason`);
    }
  });

  test('the three callbacks check through takeOAuthState; begin through beginOAuthState', () => {
    const all = readAll(scannedFiles());
    for (const f of ['routes/auth.js', 'routes/jira-auth.js', 'lib/github-install-flow.js']) {
      assert.equal(all[f].match(/\btakeOAuthState\(req\.session, state/g)?.length, 1, `${f}: one state check`);
      assert.equal(all[f].match(/\bbeginOAuthState\(req\.session, intent/g)?.length, 1, `${f}: one begin`);
    }
  });

  test('rearmOAuthState has exactly one caller, after beginInstall returned', () => {
    const all = readAll(scannedFiles());
    const calls = rearmCallers(all);
    assert.deepEqual(calls.map((c) => c.file), ['lib/github-install-flow.js'], JSON.stringify(calls));
    const lines = all['lib/github-install-flow.js'].split('\n');
    const at = calls[0].line - 1;
    const installAt = lines.findIndex((l) => /installUrl = provider\.beginInstall\(/.test(l));
    assert.ok(installAt >= 0 && installAt < at, 'beginInstall runs before the re-arm');
    assert.match(lines.slice(installAt, at).join('\n'), /catch \(err\)[\s\S]*return notConfigured\(res\)/, 'a beginInstall throw returns before the re-arm');
  });

  test('planted mutations are caught', () => {
    assert.equal(findViolations({ 'routes/x.js': 'if (state !== req.session.oauthState) {}' }).length, 1, 'a raw read');
    assert.equal(findViolations({ 'lib/x.js': '  delete session.oauthIntent' }).length, 1, 'a raw delete');
    assert.equal(findViolations({ 'lib/x.js': '  session.oauthStateAt = Date.now()' }).length, 1, 'a raw stamp write');
    assert.equal(findViolations({ 'lib/x.js': '  const i = req.session?.oauthIntent?.mode' }).length, 1, 'an optional-chained read');
    assert.equal(findViolations({ 'lib/x.js': ' * rides in `req.session.oauthIntent`' }).length, 0, 'a comment is prose');
    assert.equal(findViolations({ 'lib/oauth-state.js': 'session.oauthState = nonce' }).length, 0, 'the module itself');
    assert.equal(rearmCallers({ 'a.js': 'rearmOAuthState(s, t)', 'b.js': 'export function rearmOAuthState(session, taken) {' }).length, 1);
  });
});
