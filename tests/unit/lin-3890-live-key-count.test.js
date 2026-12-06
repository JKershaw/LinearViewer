// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-3890 outcome 10: the Agent access count counts keys that can still be used.
// Seeds expired, spent-bootstrap, live person, run-key and copied-prompt rows and
// checks the list, the person/run split, and that the count agrees with run-controls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildKeyList, isLiveKey, madeByOf, isHandAgentKey } from '../../lib/settings-keys.js';
import { takingWorkOf } from '../../lib/taking-work.js';
import { getArea } from '../../lib/settings-areas.js';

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
    row({ tokenId: 'expired', label: 'old', expiresAt: past }),
    row({ tokenId: 'spent-bootstrap', kind: 'bootstrap', consumed: true, grants: ['dispatch'], expiresAt: future }),
    row({ tokenId: 'person', label: 'laptop', scope: 'readWrite', expiresAt: future, lastUsedAt: '2026-10-25T11:00:00.000Z' }),
    row({ tokenId: 'run', label: 'dispatch-bootstrap', parentTokenId: 'bootstrap-1', origin: 'dispatch', expiresAt: future }),
    row({ tokenId: 'copied', label: 'copied prompt', parentTokenId: 'bootstrap-2', expiresAt: future })
  ],
  dispatchRows: [
    row({ tokenId: 'queue-expired', expiresAt: past }),
    row({ tokenId: 'queue-live', expiresAt: future })
  ]
});

test('the list keeps only keys that can still be used', () => {
  const keys = buildKeyList({ ...seeded(), isOwner: true, urlKey: 'w', now: NOW });
  const ids = keys.map(k => k.id).sort();
  assert.deepEqual(ids, ['copied', 'person', 'queue-live', 'run']);
});

test('who made each key is split out: by hand, a copy, a run (LIN-4699)', () => {
  const keys = buildKeyList({ ...seeded(), isOwner: true, urlKey: 'w', now: NOW });
  const by = (m) => keys.filter(k => k.madeBy === m).map(k => k.id).sort();
  assert.deepEqual(by('hand'), ['person', 'queue-live']);
  assert.deepEqual(by('copy'), ['copied']);
  assert.deepEqual(by('run'), ['run']);
});

test('the sidebar label says live keys and counts agent keys a person made by hand only', () => {
  const keys = buildKeyList({ ...seeded(), isOwner: true, urlKey: 'w', now: NOW });
  const keyCount = keys.filter(isHandAgentKey).length;
  assert.equal(keyCount, 1, 'the Simple Dispatcher key is counted under Taking work (LIN-4698)');
  assert.equal(getArea('agent-access').state({ keyCount }).text, '1 live key');
});

test('isLiveKey agrees with takingWorkOf (run controls) on unparseable, null, past and future expiry', () => {
  const cases = [
    { expiresAt: null }, { expiresAt: undefined }, { expiresAt: past }, { expiresAt: future }, { expiresAt: 'not a date' }
  ];
  for (const c of cases) {
    const r = { tokenId: 't', grants: ['take'], consumed: false, ...c };
    // LIN-4698: run controls read each way through takingWorkOf, which reads isLiveKey.
    const tw = takingWorkOf({ proxyRows: [r], dispatchRows: [r], now: NOW });
    assert.equal(isLiveKey(r, NOW), tw.runner.liveCount === 1, `runner, expiresAt=${String(c.expiresAt)}`);
    assert.equal(isLiveKey(r, NOW), tw.dispatcher.liveCount === 1, `dispatcher, expiresAt=${String(c.expiresAt)}`);
  }
});

test('a spent bootstrap is not live; an exchanged key is a copy unless Harbour minted it for a run', () => {
  assert.equal(isLiveKey({ consumed: true, expiresAt: future }, NOW), false);
  assert.equal(madeByOf({ parentTokenId: 'b', grants: [] }), 'copy');
  assert.equal(madeByOf({ parentTokenId: 'b', grants: ['dispatch'] }), 'copy');
  assert.equal(madeByOf({ parentTokenId: 'b', grants: [], origin: 'dispatch' }), 'run');
  assert.equal(madeByOf({ parentTokenId: null, grants: [] }), 'hand');
});

// LIN-4698: the merged "runner poll" became one fact per way (lib/taking-work.js); each reads the same predicate.
test('each way of taking work ignores an expired key', () => {
  const tw = takingWorkOf({
    proxyRows: [
      { tokenId: 'r', grants: ['take'], consumed: false, expiresAt: past, lastUsedAt: '2026-10-25T11:59:00.000Z' }
    ],
    dispatchRows: [{ tokenId: 'q', expiresAt: past, lastUsedAt: '2026-10-25T11:59:00.000Z' }],
    now: NOW
  });
  assert.equal(tw.runner.state, 'none');
  assert.equal(tw.runner.lastUsedAt, null);
  assert.equal(tw.dispatcher.state, 'none');
});
