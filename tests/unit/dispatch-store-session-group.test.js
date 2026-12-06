// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for the durable session-group id plumbing (LIN-1341).
 *
 * `runId` is the id readers group follow-ups by, O(1), instead of
 * walking the followUpTo chain. The store mints it at `addItem` per the
 * precedence rule: an inherited parent group (passed in by the caller, e.g.
 * `createDispatchItem`'s follow-up inheritance seam) ?? this item's own
 * `reportsTo` ?? this doc's own freshly-minted `_id`. These tests pin that
 * precedence and that the field survives every seam a reader depends on:
 * addItem persistence, archive-to-history, the getItemStatus/_formatItem/
 * _formatHistoryItem read shapes, and the listItems/listHistory query filters.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createMockCollection } from '../fixtures/mock-collection.js';

function makeStore() {
  return new DispatchQueueStore({
    collection: createMockCollection(),
    historyCollection: createMockCollection()
  });
}

test('a fresh root dispatch (no followUpTo, no reportsTo) mints runId as its own doc id', async () => {
  const store = makeStore();
  const doc = await store.addItem('acme', { prompt: 'do the thing' });
  assert.equal(doc.runId, doc._id);
});

test('an autopilot worker (reportsTo set, no explicit runId) uses its reportsTo as the group', async () => {
  const store = makeStore();
  const doc = await store.addItem('acme', { prompt: 'work', reportsTo: 'ap-1' });
  assert.equal(doc.runId, 'ap-1');
});

test('an explicit runId (as a follow-up inheritance seam would pass) wins over reportsTo and own id', async () => {
  const store = makeStore();
  const doc = await store.addItem('acme', { prompt: 'reply', reportsTo: 'ap-1', runId: 'inherited-group' });
  assert.equal(doc.runId, 'inherited-group');
});

test('runId is carried into history on archive (takeItem)', async () => {
  const store = makeStore();
  const created = await store.addItem('acme', { prompt: 'do the thing' });

  const taken = await store.takeItem(created._id, 'acme');
  assert.equal(taken.runId, created.runId);

  const status = await store.getItemStatus('acme', created._id);
  assert.equal(status.runId, created.runId);
});

test('the _formatItem seam (poll/listItems) exposes runId to the consumer', async () => {
  const store = makeStore();
  const created = await store.addItem('acme', { prompt: 'do the thing', reportsTo: 'ap-2' });

  const items = await store.pollAvailable('acme');

  assert.equal(items.length, 1);
  assert.equal(items[0].runId, 'ap-2');
});

test('listItems({ runId }) restricts to one durable group', async () => {
  const store = makeStore();
  await store.addItem('acme', { prompt: 'a', runId: 'grp-1' });
  await store.addItem('acme', { prompt: 'b', runId: 'grp-2' });

  const items = await store.listItems('acme', { runId: 'grp-1' });
  assert.equal(items.length, 1);
  assert.equal(items[0].runId, 'grp-1');
});

test('listHistory({ runId }) restricts to one durable group', async () => {
  const store = makeStore();
  const a = await store.addItem('acme', { prompt: 'a', runId: 'grp-1' });
  const b = await store.addItem('acme', { prompt: 'b', runId: 'grp-2' });
  await store.takeItem(a._id, 'acme');
  await store.takeItem(b._id, 'acme');

  const { items } = await store.listHistory('acme', { runId: 'grp-1' });
  assert.equal(items.length, 1);
  assert.equal(items[0].runId, 'grp-1');
});

test('a pre-field row (runId absent) round-trips as null everywhere, never throws', async () => {
  // Simulates a doc written before LIN-1341 by inserting directly, bypassing
  // addItem's minting.
  const store = makeStore();
  await store.collection.insertOne({
    _id: 'legacy-1', urlKey: 'acme', prompt: 'old', promptName: 'Prompt', kind: 'custom',
    dispatchedAt: new Date(), target: 'cli', expiresAt: new Date(Date.now() + 100000)
  });

  const items = await store.listItems('acme');
  assert.equal(items.length, 1);
  assert.equal(items[0].runId, null);

  const status = await store.getItemStatus('acme', 'legacy-1');
  assert.equal(status.runId, null);
});

// LIN-1118 — a composite/opaque reportsTo now reaches the store, so the two
// downstream ID behaviours it feeds must be ASSERTED, not left to luck.
test('a composite reportsTo is stored verbatim and becomes the durable runId', async () => {
  const store = makeStore();
  const composite = 'LIN-1117-autopilot-standalone-2026-07-07';
  const doc = await store.addItem('acme', { prompt: 'work', reportsTo: composite });

  // Opaque all the way down: no parsing, no normalisation, no re-minting.
  assert.equal(doc.reportsTo, composite); // LIN-4626: stored as `reportsTo` (the raw row no longer carries `sessionId`)
  assert.equal(doc.runId, composite);

  const status = await store.getItemStatus('acme', doc._id);
  assert.equal(status.runId, composite);
});

test('stepId does NOT inherit a composite reportsTo (guards the LIN-1461 sibling collapse)', async () => {
  // stepId keeps exactly two tiers — inherited anchor ?? own _id. A reportsTo
  // tier would give every sibling worker an autopilot fans out one identical
  // stepId. Widening reportsTo's shape must not tempt a later refactor into
  // adding that tier.
  const store = makeStore();
  const composite = 'LIN-1117-autopilot-standalone-2026-07-07';
  const a = await store.addItem('acme', { prompt: 'sibling a', reportsTo: composite });
  const b = await store.addItem('acme', { prompt: 'sibling b', reportsTo: composite });

  assert.equal(a.stepId, a._id);
  assert.equal(b.stepId, b._id);
  assert.notEqual(a.stepId, composite);
  assert.notEqual(a.stepId, b.stepId, 'siblings sharing a reportsTo keep distinct lineage anchors');
});
