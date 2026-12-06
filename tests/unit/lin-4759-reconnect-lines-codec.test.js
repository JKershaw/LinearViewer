// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (plan-daaaf032 item 3, beat 4): the session's edge-held Reconnect lines, the codec's half and the reconcile's.
 *
 * lib/session-codec.js owns the field (`RECONNECT_LINES_FIELD`): `writeReconnectLines` replaces it with id/urlKey/provider
 * only, one per workspace, capped (the reconcile hands it `LOST_WORKSPACES_MAX`); `clearReconnectLine` takes one off
 * (Dismiss); `reconnectLinesOf` reads it. The reconcile (lib/account-workspace-restore.js) writes it from what the
 * account holds, never onto the lost list, and changes nothing when the account cannot be read (reconcile never fails a
 * request, and an unreadable store is not "holds nothing"). The frame's union (`frameReconnectLines`) reads the session
 * alone.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-reconnect-lines-codec.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { RECONNECT_LINES_FIELD, reconnectLinesOf, writeReconnectLines, clearReconnectLine } from '../../lib/session-codec.js';
import { LOST_WORKSPACES_FIELD, LOST_WORKSPACES_MAX } from '../../lib/workspace.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { frameReconnectLines } from '../../lib/components/frame.js';

describe('LIN-4759: the codec owns the session\'s edge-held Reconnect lines', () => {
  test('a write keeps id/urlKey/provider only, one line per workspace (by id or urlKey), and none clears the field', () => {
    const session = {};
    writeReconnectLines(session, [
      { workspaceId: 'w1', urlKey: 'one', provider: 'linear', name: 'One', accessToken: 'secret' },
      { workspaceId: 'w1', urlKey: 'one-again', provider: 'linear' },
      { workspaceId: 'w9', urlKey: 'one', provider: 'jira' },
      { workspaceId: 'w2', urlKey: null, provider: null },
      { workspaceId: null, urlKey: null },
      null,
    ], LOST_WORKSPACES_MAX);
    assert.deepEqual(session[RECONNECT_LINES_FIELD], [
      { id: 'w1', urlKey: 'one', provider: 'linear' },
      { id: 'w2', urlKey: null, provider: null },
    ]);
    assert.deepEqual(reconnectLinesOf(session), session[RECONNECT_LINES_FIELD]);
    writeReconnectLines(session, [], LOST_WORKSPACES_MAX);
    assert.equal(Object.hasOwn(session, RECONNECT_LINES_FIELD), false, 'no line, no field');
  });

  test('a write is capped by the max it is handed (the reconcile hands it LOST_WORKSPACES_MAX)', () => {
    const session = {};
    const many = Array.from({ length: LOST_WORKSPACES_MAX + 7 }, (_, i) => ({ workspaceId: `w${i}`, urlKey: `k${i}`, provider: 'linear' }));
    writeReconnectLines(session, many, LOST_WORKSPACES_MAX);
    assert.equal(session[RECONNECT_LINES_FIELD].length, LOST_WORKSPACES_MAX);
    writeReconnectLines(session, many, undefined);
    assert.equal(Object.hasOwn(session, RECONNECT_LINES_FIELD), false, 'no cap handed, nothing written');
  });

  test('Dismiss\'s clear takes off the one workspace, by id or by urlKey, and the last one clears the field', () => {
    const session = {};
    writeReconnectLines(session, [
      { workspaceId: 'w1', urlKey: 'one', provider: 'linear' },
      { workspaceId: 'w2', urlKey: 'two', provider: 'linear' },
      { workspaceId: 'w3', urlKey: null, provider: null },
    ], LOST_WORKSPACES_MAX);
    clearReconnectLine(session, { workspaceId: 'w1' });
    clearReconnectLine(session, { urlKey: 'two' });
    assert.deepEqual(reconnectLinesOf(session), [{ id: 'w3', urlKey: null, provider: null }]);
    clearReconnectLine(session, { workspaceId: '', urlKey: '' });
    assert.equal(reconnectLinesOf(session).length, 1, 'naming nothing clears nothing');
    clearReconnectLine(session, { workspaceId: 'w3', urlKey: null });
    assert.equal(Object.hasOwn(session, RECONNECT_LINES_FIELD), false);
  });

  test('a read of a field that is not a list, or holds junk, is the lines it can read', () => {
    assert.deepEqual(reconnectLinesOf({ [RECONNECT_LINES_FIELD]: 'x' }), []);
    assert.deepEqual(reconnectLinesOf(null), []);
    assert.deepEqual(reconnectLinesOf({ [RECONNECT_LINES_FIELD]: [null, 7, { id: 'w', urlKey: 'k', provider: 'linear', extra: 1 }] }), [{ id: 'w', urlKey: 'k', provider: 'linear' }]);
  });
});

/** A restore over stores that hold one live edge with nothing to open it, and the account's other reads empty. */
function restoreOver({ edges, registry, failRead = false }) {
  return createWorkspaceRestore({
    accountStore: { resolveCanonicalAccountId: async (id) => id, listMergedAccounts: async () => [], listEmailIdentities: async () => [] },
    accountWorkspaceStore: {
      listEdgesForAccounts: async () => { if (failRead) throw new Error('store down'); return edges; },
      listWorkspacesWithNoEdge: async () => [],
      bindAccountToWorkspace: async () => {},
    },
    workspaceStore: { getRegistryEntriesByIds: async (ids) => new Map(ids.filter(id => registry[id]).map(id => [id, registry[id]])) },
    readAccountReferents: async () => [],
    logger: { error() {}, info() {} },
  });
}

describe('LIN-4759: reconcile writes the account\'s Reconnect lines onto the session, through the codec', () => {
  test('a live edge nothing opens becomes a session line, never a lost entry; a held one does not', async () => {
    const restore = restoreOver({
      edges: [{ workspaceId: 'ws-edge' }, { workspaceId: 'ws-held' }],
      registry: { 'ws-edge': { id: 'ws-edge', urlKey: 'edge-ws', provider: 'linear' }, 'ws-held': { id: 'ws-held', urlKey: 'held-ws', provider: 'linear' } },
    });
    const session = { accountId: 'A', workspaces: [{ id: 'ws-held', urlKey: 'held-ws', provider: 'linear', accessToken: 't' }] };
    const result = await restore.reconcile(session);
    assert.equal(result.ok, true);
    assert.deepEqual(session[RECONNECT_LINES_FIELD], [{ id: 'ws-edge', urlKey: 'edge-ws', provider: 'linear' }]);
    assert.equal(session[LOST_WORKSPACES_FIELD], undefined, 'the lost list is not where an edge-held line goes');
  });

  test('a reconcile that reads nothing to reconnect clears the last list; an unreadable account changes neither list', async () => {
    const session = { accountId: 'A', workspaces: [], [RECONNECT_LINES_FIELD]: [{ id: 'old', urlKey: 'old-ws', provider: 'linear' }], [LOST_WORKSPACES_FIELD]: [{ id: 'gone', urlKey: 'gone-ws', provider: 'linear', name: 'gone-ws' }] };
    const down = await restoreOver({ edges: [], registry: {}, failRead: true }).reconcile(session);
    assert.equal(down.ok, false, 'the read failed');
    assert.deepEqual(reconnectLinesOf(session), [{ id: 'old', urlKey: 'old-ws', provider: 'linear' }], 'unreadable is not "holds nothing"');
    assert.equal(session[LOST_WORKSPACES_FIELD].length, 1, 'nor is the lost list pruned on a failed read');

    await restoreOver({ edges: [], registry: {} }).reconcile(session);
    assert.equal(Object.hasOwn(session, RECONNECT_LINES_FIELD), false, 'the account holds none now');
    assert.equal(session[LOST_WORKSPACES_FIELD].length, 1, 'a lost entry whose workspace is not removed stays');
  });

  test('a lost entry whose workspace the account has removed leaves the lost list at the reconcile', async () => {
    const session = { accountId: 'A', workspaces: [], [LOST_WORKSPACES_FIELD]: [
      { id: 'ws-removed', urlKey: 'removed-ws', provider: 'linear', name: 'removed-ws' },
      { id: 'ws-kept', urlKey: 'kept-ws', provider: 'linear', name: 'kept-ws' },
    ] };
    await restoreOver({ edges: [{ workspaceId: 'ws-removed', removedAt: new Date() }, { workspaceId: 'ws-kept' }], registry: {} }).reconcile(session);
    assert.deepEqual(session[LOST_WORKSPACES_FIELD].map(e => e.urlKey), ['kept-ws']);
  });
});

describe('LIN-4759: the frame\'s list is the lost list and the session lines, read from the session alone', () => {
  test('lost first, one per workspace, held ones left out; names from the lost entry, else the urlKey, else the id', () => {
    const session = {
      workspaces: [{ id: 'ws-held', urlKey: 'held' }],
      [LOST_WORKSPACES_FIELD]: [{ id: 'ws-l', urlKey: 'lost', provider: 'linear', name: 'Lost Co' }, { id: 'ws-held', urlKey: 'held', provider: 'linear', name: 'held' }],
      [RECONNECT_LINES_FIELD]: [{ id: 'ws-l', urlKey: null, provider: null }, { id: 'ws-e', urlKey: 'edge', provider: 'jira' }, { id: 'ws-n', urlKey: null, provider: null }],
    };
    assert.deepEqual(frameReconnectLines(session), [
      { id: 'ws-l', urlKey: 'lost', provider: 'linear', name: 'Lost Co' },
      { id: 'ws-e', urlKey: 'edge', provider: 'jira', name: 'edge' },
      { id: 'ws-n', urlKey: null, provider: null, name: 'ws-n' },
    ]);
    assert.deepEqual(frameReconnectLines(undefined), []);
  });
});
