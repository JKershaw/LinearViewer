// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4648 decision 7: every tracker write made through Harbour says "the workspace changed" (lib/tracker-changes.js),
 * so the next page anyone opens is never served the pre-change copy.
 *
 * The scan finds every provider write call outside lib/providers/ and fails on a file that makes one without calling
 * `workspaceChanged` at least as often as it writes. A write path added later is caught here, before it can leave a stale
 * page copy behind. The route-level witnesses are in tests/unit/proxy-jira-write-routes.test.js (agent API and session
 * lanes) and below (the records tracker port).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4648-write-sites.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackerPortOf } from '../../lib/records-tracker.js';
import { PartialWriteError } from '../../lib/partial-write-error.js';
import { setWorkspaceChangeListener, workspaceChanged } from '../../lib/tracker-changes.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** A provider write: every method a provider exposes that changes the tracker's data. */
const WRITE_CALL = /\.(createIssue|updateIssue|updateIssueLabels|createComment|addLabel|removeLabel|deleteComment|updateComment|createRelation|deleteRelation)\(/g;
const MARK_CALL = /\bworkspaceChanged\(/g;

/**
 * Files that write and are not Harbour changing a person's workspace, each with its reason.
 */
const NOT_A_CHANGE = {
  'routes/test.js': 'the test router seeds fixtures; every seed seam resets the key (lib/key-state-holders.js), which clears the copies',
  'lib/local-store.js': 'the local provider\'s own store, called by that provider (`this.createIssue`); the local provider serves no page copy',
};

function sourceFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (rel === 'lib/providers') continue;
        walk(rel);
      } else if (entry.name.endsWith('.js')) {
        out.push(rel);
      }
    }
  };
  walk('lib');
  walk('routes');
  out.push('server.js');
  return out;
}

/** Count the matches of `re` in code, leaving out line and block comments. */
function countInCode(source, re) {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((line) => line.replace(/^\s*\/\/.*$/, '')).join('\n');
  return (code.match(re) || []).length;
}

describe('every provider write outside lib/providers/ marks the workspace changed (LIN-4648 decision 7)', () => {
  test('each writing file calls workspaceChanged at least once per write call', () => {
    const problems = [];
    const writers = [];
    for (const rel of sourceFiles()) {
      if (rel === 'lib/tracker-changes.js') continue;
      const source = fs.readFileSync(path.join(REPO, rel), 'utf8');
      const writes = countInCode(source, WRITE_CALL);
      if (writes === 0 || NOT_A_CHANGE[rel]) continue;
      writers.push(rel);
      const marks = countInCode(source, MARK_CALL);
      if (marks < writes) problems.push(`${rel}: ${writes} provider write call(s), ${marks} workspaceChanged call(s). Call workspaceChanged after each successful write (lib/tracker-changes.js)`);
    }
    assert.deepEqual(problems, [], problems.join('\n'));
    // The sites the plan found; a new one appears here and must be marked above to pass.
    assert.deepEqual(writers.sort(), [
      'lib/records-tracker.js',
      'routes/proxy-writes.js',
      'routes/workspace-api-feedback.js',
      'routes/workspace-api-issue-write.js',
      'routes/workspace-api-run-evidence.js',
    ]);
  });

  test('the scan sees a write it was not told about (the tripwire)', () => {
    const synthetic = 'export async function rename(provider, scope) {\n  return provider.updateIssue(scope, "A-1", { title: "x" });\n}\n';
    assert.equal(countInCode(synthetic, WRITE_CALL), 1);
    assert.equal(countInCode(synthetic, MARK_CALL), 0);
    assert.equal(countInCode('// provider.updateIssue(scope)\n', WRITE_CALL), 0, 'a comment is not a write');
  });
});

describe('the listener seam (lib/tracker-changes.js)', () => {
  test('a throwing listener never fails the write; no listener is a no-op', () => {
    const previous = setWorkspaceChangeListener(() => { throw new Error('boom'); });
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.doesNotThrow(() => workspaceChanged({ urlKey: 'acme' }));
      setWorkspaceChangeListener(null);
      assert.doesNotThrow(() => workspaceChanged({ urlKey: 'acme' }));
    } finally {
      console.error = originalError;
      setWorkspaceChangeListener(previous);
    }
  });
});

describe('the records tracker port marks its writes (child tickets, plan summaries)', () => {
  const provider = {
    issueDetail: async (_scope, ref) => ({ id: `id-${ref}`, teamId: 'team-1' }),
    createFields: () => ['teamId'],
    createIssue: async () => ({ success: true, issue: { identifier: 'ENG-9' } }),
    createComment: async () => ({ success: true, comment: { id: 'c-1' } }),
  };

  test('a child ticket and a comment each say the workspace changed, with the writer it was given', async () => {
    const changes = [];
    const previous = setWorkspaceChangeListener((change) => changes.push(change));
    try {
      const port = trackerPortOf({ provider, scope: 'token', changedBy: { urlKey: 'acme', accountId: 'acct-1' } });
      assert.deepEqual(await port.createChild('ENG-1', { title: 'Child', description: '' }), { identifier: 'ENG-9' });
      await port.comment('ENG-1', 'Plan summary', 'acme');
      assert.deepEqual(changes, [{ urlKey: 'acme', accountId: 'acct-1' }, { urlKey: 'acme', accountId: 'acct-1' }]);
    } finally {
      setWorkspaceChangeListener(previous);
    }
  });

  test('a child ticket made but not confirmed (partial write) says the workspace changed, and is not retryable', async () => {
    const changes = [];
    const previous = setWorkspaceChangeListener((change) => changes.push(change));
    try {
      const partial = async () => { throw new PartialWriteError('Jira created ENG-9 but the confirmation re-read failed', { applied: ['created'], failed: 're-read', status: 429 }); };
      const port = trackerPortOf({ provider: { ...provider, createIssue: partial }, scope: 'token', changedBy: { urlKey: 'acme', accountId: 'acct-1' } });
      const answer = await port.createChild('ENG-1', { title: 'Child', description: '' });
      assert.ok(answer.error, 'the partial write is reported as an error');
      assert.deepEqual(changes, [{ urlKey: 'acme', accountId: 'acct-1' }]);
    } finally {
      setWorkspaceChangeListener(previous);
    }
  });

  test('a refused child ticket changes nothing', async () => {
    const changes = [];
    const previous = setWorkspaceChangeListener((change) => changes.push(change));
    try {
      const port = trackerPortOf({ provider: { ...provider, createIssue: async () => ({ success: false }) }, scope: 'token', changedBy: { urlKey: 'acme' } });
      assert.equal((await port.createChild('ENG-1', { title: 'Child', description: '' })).retryable, true);
      assert.deepEqual(changes, []);
    } finally {
      setWorkspaceChangeListener(previous);
    }
  });
});
