/**
 * Unit tests for persisting the additive feedback-entry `kind`/`rootItemId`
 * fields in DispatchQueueStore#addFeedback (LIN-1297). The store trusts what
 * it is given (the route is the validation boundary, see feedback-route level
 * tests in tests/e2e/dispatch.spec.js) — these tests pin the storage shape:
 * present when truthy, absent (not null) when omitted, so a POST that omits
 * them yields a byte-identical entry to pre-LIN-1297 behavior.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { FEEDBACK_ENTRY_KINDS } from '../../lib/dispatch-feedback-kinds.js';

const URL_KEY = 'acme';

function makeStore() {
  const collection = createMockCollection();
  const historyCollection = createMockCollection();
  return new DispatchQueueStore({ collection, historyCollection });
}

async function takenItem(store) {
  const item = await store.addItem(URL_KEY, {
    prompt: 'do the thing',
    kind: 'implementation',
    issueIdentifier: 'LIN-42'
  });
  await store.takeItem(item._id, URL_KEY, 'token-a');
  return item;
}

describe('addFeedback persists kind/rootItemId (LIN-1297)', () => {
  test('a valid kind + rootItemId persist onto the stored feedback entry', async () => {
    const store = makeStore();
    const item = await takenItem(store);
    const rootItemId = '11111111-2222-3333-4444-555555555555';

    const res = await store.addFeedback(
      item._id,
      URL_KEY,
      { message: 'Heartbeat', kind: 'heartbeat', stepId: rootItemId },
      'token-a'
    );

    assert.ok(res && res.success);
    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.equal(doc.feedback[0].kind, 'heartbeat');
    assert.equal(doc.feedback[0].stepId, rootItemId);
  });

  test('omitted kind/rootItemId are absent (not null) on the stored entry, byte-identical to prior shape', async () => {
    const store = makeStore();
    const item = await takenItem(store);

    await store.addFeedback(item._id, URL_KEY, { message: 'plain feedback' }, 'token-a');

    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.deepEqual(doc.feedback[0], {
      message: 'plain feedback',
      url: null,
      urlLabel: null,
      timestamp: doc.feedback[0].timestamp
    });
    assert.ok(!('kind' in doc.feedback[0]));
    assert.ok(!('rootItemId' in doc.feedback[0]));
  });

  test('the store persists whatever it is given — validation is the caller/route concern', async () => {
    const store = makeStore();
    const item = await takenItem(store);

    await store.addFeedback(
      item._id,
      URL_KEY,
      { message: 'trusted input', kind: 'not-a-real-kind', stepId: 'not-a-uuid' },
      'token-a'
    );

    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.equal(doc.feedback[0].kind, 'not-a-real-kind');
    assert.equal(doc.feedback[0].stepId, 'not-a-uuid');
  });

  test('LIN-1425: "usage" is a recognized FEEDBACK_ENTRY_KINDS member', () => {
    assert.ok(FEEDBACK_ENTRY_KINDS.includes('usage'));
  });

  test('LIN-1425: a kind:"usage" feedback entry persists, keyed on rootItemId', async () => {
    const store = makeStore();
    const item = await takenItem(store);
    const rootItemId = '11111111-2222-3333-4444-555555555555';
    const message = '[usage] {"schema":1,"harness":"claude-code","model":"claude-opus-4-8","inputTokens":5529,"outputTokens":25811,"cacheCreationInputTokens":145449,"cacheCreation1hInputTokens":144502,"cacheReadInputTokens":4588835,"costUsd":null}';

    const res = await store.addFeedback(
      item._id,
      URL_KEY,
      { message, kind: 'usage', stepId: rootItemId },
      'token-a'
    );

    assert.ok(res && res.success);
    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.equal(doc.feedback[0].kind, 'usage');
    assert.equal(doc.feedback[0].stepId, rootItemId);
    assert.equal(doc.feedback[0].message, message);
  });

  test('LIN-1427: "refusal" is a recognized FEEDBACK_ENTRY_KINDS member', () => {
    assert.ok(FEEDBACK_ENTRY_KINDS.includes('refusal'));
  });

  // LIN-4541: "decision" is history: no runner may post it (the route refuses it 422). The store is not the validation
  // boundary, so a row that carries the kind (an old one) still persists and reads as given.
  test('LIN-4541: "decision" is no longer a runner-postable FEEDBACK_ENTRY_KINDS member', () => {
    assert.equal(FEEDBACK_ENTRY_KINDS.includes('decision'), false);
  });

  test('LIN-2180: a kind:"decision" feedback entry persists as given', async () => {
    const store = makeStore();
    const item = await takenItem(store);
    const rootItemId = '11111111-2222-3333-4444-555555555555';
    const message = '[decision] escalation ruling: proceed';

    const res = await store.addFeedback(
      item._id,
      URL_KEY,
      { message, kind: 'decision', stepId: rootItemId },
      'token-a'
    );

    assert.ok(res && res.success);
    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.equal(doc.feedback[0].kind, 'decision');
    assert.equal(doc.feedback[0].stepId, rootItemId);
    assert.equal(doc.feedback[0].message, message);
  });

  test('LIN-2181: kind:"decision" survives the queue→history archive projection when read back formatted (not just the raw stored doc)', async () => {
    // _formatFeedbackEntries (the projection listHistory's _formatHistoryItem
    // uses) is value-agnostic — `if (f.kind) entry.kind = f.kind` — but the
    // LIN-2180 test above only ever asserted the RAW historyCollection doc.
    // This drives the item through takeItem (archives queue → history) and
    // addFeedback, then reads it back via the same formatted path a consumer
    // would (listHistory), pinning that 'decision' survives that hop AS SUCH.
    const store = makeStore();
    const item = await takenItem(store);
    const rootItemId = '11111111-2222-3333-4444-555555555555';
    const message = '[decision] {"decision_id":"d-1","question":"proceed?"}';

    await store.addFeedback(item._id, URL_KEY, { message, kind: 'decision', stepId: rootItemId }, 'token-a');

    const { items } = await store.listHistoryWithBodies(URL_KEY, { limit: 100 });
    const formatted = items.find((i) => i._id === item._id || i.id === item._id);
    assert.ok(formatted, 'archived item should be readable via listHistoryWithBodies');
    assert.equal(formatted.feedback[0].kind, 'decision');
    assert.equal(formatted.feedback[0].message, message);
  });

  test('LIN-1427: a kind:"refusal" feedback entry posted at a [blocked] finalize boundary persists as given', async () => {
    const store = makeStore();
    const item = await takenItem(store);
    const rootItemId = '11111111-2222-3333-4444-555555555555';
    const message = '[blocked] refused to proceed: task required bypassing a safety control';

    const res = await store.addFeedback(
      item._id,
      URL_KEY,
      { message, kind: 'refusal', stepId: rootItemId },
      'token-a'
    );

    assert.ok(res && res.success);
    const doc = store.historyCollection._docs.find(d => d._id === item._id);
    assert.equal(doc.feedback[0].kind, 'refusal');
    assert.equal(doc.feedback[0].stepId, rootItemId);
    assert.equal(doc.feedback[0].message, message);
  });
});
