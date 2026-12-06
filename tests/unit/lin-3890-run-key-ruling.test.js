// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-3890 outcome 10, the operator's ruling of 25 Oct: count only keys a person made ("N live keys"),
// and show per-run keys as a summary row. This seeds the ruling's own example: an expired person key,
// a consumed bootstrap, a live run working token, a live prompt-proxy token, a live New key and a live
// runner key. LIN-4698 moved the runner key to Taking work, and LIN-4699 splits the short-lived keys by
// who made them (`madeBy`): the copy under "Copied prompts · 1", the run's key under "Made for runs · 1",
// and the sidebar counts the New key alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildKeyList, madeByOf, isHandAgentKey } from '../../lib/settings-keys.js';
import { getArea } from '../../lib/settings-areas.js';
import { agentAccessBody } from '../../lib/render-settings-workspace.js';

const NOW = Date.parse('2026-10-25T12:00:00.000Z');
const future = '2026-11-20T12:00:00.000Z';
const past = '2026-10-20T12:00:00.000Z';

const row = (over) => ({
  tokenId: over.tokenId, label: '', kind: 'standard', scope: 'read', grants: [],
  expiresAt: future, lastUsedAt: null, consumed: false, parentTokenId: null, hasOwner: true,
  ...over
});

const seeded = () => ({
  proxyRows: [
    row({ tokenId: 'expired-person', label: 'old laptop', expiresAt: past }),
    row({ tokenId: 'spent-bootstrap', kind: 'bootstrap', label: 'dispatch-bootstrap', consumed: true }),
    row({ tokenId: 'run-token', label: 'dispatch-bootstrap', parentTokenId: 'spent-bootstrap-2', origin: 'dispatch' }),
    row({ tokenId: 'prompt-proxy-token', label: 'prompt-proxy', scope: 'readWrite' }),
    row({ tokenId: 'new-key', label: 'laptop', scope: 'readWrite' }),
    row({ tokenId: 'runner-key', label: 'runner', grants: ['take', 'dispatch'], scope: 'readWrite' })
  ],
  dispatchRows: []
});

test('the ruling example: the sidebar counts the New key; the copy and the run key are their own groups', () => {
  const keys = buildKeyList({ ...seeded(), isOwner: true, urlKey: 'w', now: NOW });
  const keyCount = keys.filter(isHandAgentKey).length;
  assert.equal(getArea('agent-access').state({ keyCount }).text, '1 live key');
  const html = agentAccessBody({ urlKey: 'w', keys, now: NOW });
  assert.match(html, /Copied prompts · 1/);
  assert.match(html, /Made for runs · 1/);
  assert.doesNotMatch(html, /Run keys/);
  assert.doesNotMatch(html, /expired-person|spent-bootstrap/, 'an expired or spent key is not listed');
});

test('the hand row is the New key; the runner key is under Taking work; the copy and the run key are split', () => {
  const keys = buildKeyList({ ...seeded(), isOwner: true, urlKey: 'w', now: NOW });
  assert.deepEqual(keys.filter(isHandAgentKey).map(k => k.id), ['new-key']);
  assert.deepEqual(keys.filter(k => k.way).map(k => k.id), ['runner-key']);
  assert.deepEqual(keys.filter(k => k.madeBy === 'copy' && !k.way).map(k => k.id), ['prompt-proxy-token']);
  assert.deepEqual(keys.filter(k => k.madeBy === 'run').map(k => k.id), ['run-token']);
});

test('madeByOf: Harbour\'s origin is a run; a bootstrap, its exchange or the prompt-proxy label is a copy; else by hand', () => {
  assert.equal(madeByOf({ kind: 'bootstrap', grants: [] }), 'copy');
  assert.equal(madeByOf({ label: 'prompt-proxy', grants: [] }), 'copy');
  assert.equal(madeByOf({ label: 'prompt-proxy', grants: ['dispatch'] }), 'copy', 'a grant does not make a key a person\'s');
  assert.equal(madeByOf({ kind: 'bootstrap', grants: ['dispatch'], origin: 'dispatch' }), 'run');
  assert.equal(madeByOf({ label: 'laptop', grants: [] }), 'hand');
  assert.equal(madeByOf({ label: 'laptop', grants: [], origin: 'person' }), 'hand');
});
