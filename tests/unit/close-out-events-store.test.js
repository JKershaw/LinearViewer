// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/close-out-events-store.js (LIN-3248, P3 of LIN-2949; S16).
 *
 * Run with: node --test tests/unit/close-out-events-store.test.js
 *
 * Covers the append-only record contract: the full schema, a person/press split,
 * the open-ledger-item counts at merge, idempotency on `urlKey + prUrl +
 * headSha`, that recording never throws, and that reads are scoped and
 * fail-open. Reads run on a real MangoDB engine.
 */
import { test, describe, beforeEach, before, after } from 'node:test';
import assert from 'node:assert';
import { CloseOutEventsStore, validateCloseOutEvent, CLOSE_OUT_BY, MERGED_SINCE_LIMIT } from '../../lib/close-out-events-store.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';

const PR_URL = 'https://github.com/JKershaw/LinearViewer/pull/41';

const personMerge = (over = {}) => ({
  urlKey: 'ws',
  accountId: 'acct-1',
  issueId: 'uuid-42',
  issueIdentifier: 'LIN-42',
  by: 'person',
  prUrl: PR_URL,
  headSha: 'abc1234',
  merged: true,
  openFindings: { state: 'read', count: 3 },
  ...over,
});

const pressEvent = (over = {}) => ({
  urlKey: 'ws',
  accountId: 'acct-1',
  issueId: 'uuid-42',
  issueIdentifier: 'LIN-42',
  by: 'press',
  dispatchId: 'dispatch-9',
  prUrl: PR_URL,
  headSha: 'abc1234',
  merged: false,
  openFindings: { state: 'read', count: 0 },
  ...over,
});

const harness = createMangoTmpdir('lin-3248-close-out-events-');
before(() => harness.connect());
after(() => harness.close());

describe('vocabulary + validation', () => {
  test('CLOSE_OUT_BY is frozen and exactly person/press/close-out', () => {
    assert.deepStrictEqual([...CLOSE_OUT_BY], ['person', 'press', 'close-out']);
    assert.ok(Object.isFrozen(CLOSE_OUT_BY));
  });

  test('accepts a person merge and a press', () => {
    assert.strictEqual(validateCloseOutEvent(personMerge()), null);
    assert.strictEqual(validateCloseOutEvent(pressEvent()), null);
  });

  test('rejects out-of-vocabulary and broken invariants', () => {
    const cases = {
      'missing urlKey': personMerge({ urlKey: '' }),
      'missing issueIdentifier': personMerge({ issueIdentifier: null }),
      'missing prUrl': personMerge({ prUrl: undefined }),
      'unknown by': personMerge({ by: 'robot' }),
      'press without dispatchId': pressEvent({ dispatchId: null }),
      'person with a dispatchId': personMerge({ dispatchId: 'd-1' }),
      'merged not boolean': personMerge({ merged: 'yes' }),
      'negative count': personMerge({ openFindings: { state: 'read', count: -1 } }),
      'non-integer count': personMerge({ openFindings: { state: 'read', count: 0.5 } }),
      'a read with no count': personMerge({ openFindings: { state: 'read', count: null } }),
      'a not-read with a count': personMerge({ openFindings: { state: 'not-read', count: 0 } }),
      'a legacy stamp (no longer written)': personMerge({ openFindings: { state: 'legacy', count: 1 } }),
      'oversized identifier': personMerge({ issueIdentifier: 'x'.repeat(201) }),
      'control characters': personMerge({ issueIdentifier: 'LIN-42\n' }),
    };
    for (const [name, event] of Object.entries(cases)) {
      assert.strictEqual(typeof validateCloseOutEvent(event), 'string', name);
    }
    assert.strictEqual(typeof validateCloseOutEvent(null), 'string');
  });
});

describe('CloseOutEventsStore.record', () => {
  let db;
  let store;

  beforeEach(() => {
    db = harness.freshDb();
    store = new CloseOutEventsStore({ collection: db.collection('close-out-events') });
  });

  test('stores one document per event with the full schema and a server timestamp', async () => {
    const before = Date.now();
    const doc = await store.record(personMerge());
    const [stored] = await db.collection('close-out-events').find({}).toArray();
    assert.deepStrictEqual(Object.keys(stored).sort(), [
      '_id', 'accountId', 'at', 'by', 'dispatchId', 'doneAt', 'doneError', 'headSha', 'issueId', 'issueIdentifier', 'merged', 'openFindings', 'prMergedAt', 'prOpenedAt', 'prUrl', 'urlKey'
    ]);
    assert.deepStrictEqual(stored.openFindings, { state: 'read', count: 3 });
    assert.strictEqual(stored.prOpenedAt, null);
    assert.strictEqual(stored.prMergedAt, null);
    assert.strictEqual(stored._id, doc._id);
    assert.strictEqual(stored.by, 'person');
    assert.strictEqual(stored.dispatchId, null);
    assert.strictEqual(stored.doneAt, null);
    assert.strictEqual(stored.doneError, null);
    assert.strictEqual(stored.merged, true);
    assert.ok(new Date(stored.at).getTime() >= before);
  });

  test('LIN-3713: records the forge times as Dates (from ISO strings or Dates) and shape() returns ISO', async () => {
    const doc = await store.record(personMerge({ prOpenedAt: '2026-06-01T08:00:00Z', prMergedAt: new Date('2026-06-01T10:30:00Z') }));
    const [stored] = await db.collection('close-out-events').find({}).toArray();
    assert.ok(new Date(stored.prOpenedAt).getTime() === Date.parse('2026-06-01T08:00:00Z'));
    assert.ok(new Date(stored.prMergedAt).getTime() === Date.parse('2026-06-01T10:30:00Z'));
    assert.ok(doc.prOpenedAt instanceof Date);
    const read = await store.findMergedByPr({ urlKey: 'ws', prUrl: PR_URL });
    assert.strictEqual(read.prOpenedAt, '2026-06-01T08:00:00.000Z');
    assert.strictEqual(read.prMergedAt, '2026-06-01T10:30:00.000Z');
    assert.ok(read.at, '`at` keeps its meaning: when Harbour observed the merge');
  });

  test('LIN-3713: a bad forge time rejects the whole event; an old event with neither field reads null', async () => {
    for (const bad of ['garbage', NaN, 12345, {}, new Date('nope')]) {
      assert.strictEqual(validateCloseOutEvent(personMerge({ prOpenedAt: bad })), 'prOpenedAt must be a valid date', String(bad));
      assert.strictEqual(validateCloseOutEvent(personMerge({ prMergedAt: bad })), 'prMergedAt must be a valid date', String(bad));
      assert.strictEqual(await store.record(personMerge({ prMergedAt: bad })), null);
    }
    assert.strictEqual(validateCloseOutEvent(personMerge({ prOpenedAt: null, prMergedAt: undefined })), null);
    await db.collection('close-out-events').insertOne({
      _id: 'old', urlKey: 'ws', issueIdentifier: 'LIN-1', by: 'person', prUrl: PR_URL, headSha: 'a', merged: true, openItems: {}, at: new Date()
    });
    const old = await store.findMergedByPr({ urlKey: 'ws', prUrl: PR_URL });
    assert.strictEqual(old.prOpenedAt, null);
    assert.strictEqual(old.prMergedAt, null);
  });

  // LIN-4527: stored events are not rewritten. An event with only the old openItems counts (no openFindings) reads its
  // stamp as null, never as zero; a stored `legacy` stamp loads unchanged; a read of zero stays zero; openItems is no
  // longer part of the read shape.
  test('LIN-4527: stored stamps load as written: no openFindings reads null (never zero), a legacy stamp and a read of zero load unchanged', async () => {
    const col = db.collection('close-out-events');
    const base = { urlKey: 'ws', issueIdentifier: 'LIN-1', by: 'person', headSha: 'a', merged: true, at: new Date() };
    await col.insertOne({ ...base, _id: 'old-counts', prUrl: 'https://github.com/o/r/pull/1', openItems: { inside: 0, outside: 0, unknown: 4, total: 4 } });
    await col.insertOne({ ...base, _id: 'legacy', prUrl: 'https://github.com/o/r/pull/2', openFindings: { state: 'legacy', count: 2 }, openItems: { inside: 0, outside: 0, unknown: 2, total: 2 } });
    await col.insertOne({ ...base, _id: 'zero', prUrl: 'https://github.com/o/r/pull/3', openFindings: { state: 'read', count: 0 }, openItems: { inside: 0, outside: 0, unknown: 0, total: 0 } });
    const old = await store.findMergedByPr({ urlKey: 'ws', prUrl: 'https://github.com/o/r/pull/1' });
    assert.strictEqual(old.openFindings, null, 'an event with no stamp reads null, not zero');
    assert.ok(!('openItems' in old), 'openItems is not in the read shape');
    const legacy = await store.findMergedByPr({ urlKey: 'ws', prUrl: 'https://github.com/o/r/pull/2' });
    assert.deepStrictEqual(legacy.openFindings, { state: 'legacy', count: 2 });
    const zero = await store.findMergedByPr({ urlKey: 'ws', prUrl: 'https://github.com/o/r/pull/3' });
    assert.deepStrictEqual(zero.openFindings, { state: 'read', count: 0 });
  });

  test('records a press with its dispatchId', async () => {
    await store.record(pressEvent());
    const [stored] = await db.collection('close-out-events').find({}).toArray();
    assert.strictEqual(stored.by, 'press');
    assert.strictEqual(stored.dispatchId, 'dispatch-9');
    assert.strictEqual(stored.merged, false);
  });

  test('is idempotent on urlKey + prUrl + headSha + by: a repeat returns the first doc, no second row', async () => {
    const first = await store.record(personMerge());
    const second = await store.record(personMerge({ accountId: 'acct-2', openFindings: { state: 'read', count: 9 } }));
    assert.strictEqual(second._id, first._id);
    assert.strictEqual((await db.collection('close-out-events').find({}).toArray()).length, 1);
  });

  test('B2: a press followed by a person merge on the same head records TWO docs, and the merge carries merged + the open-findings stamp', async () => {
    const press = await store.record(pressEvent({ merged: false }));
    const merge = await store.record(personMerge({ merged: true, openFindings: { state: 'read', count: 3 } }));
    assert.notStrictEqual(merge._id, press._id);
    const docs = await db.collection('close-out-events').find({}).toArray();
    assert.strictEqual(docs.length, 2);
    const mergeDoc = docs.find(d => d.by === 'person');
    assert.strictEqual(mergeDoc.merged, true);
    assert.deepStrictEqual(mergeDoc.openFindings, { state: 'read', count: 3 });
    // The key is scoped by `by`: each kind answers for itself on the same head.
    const personHit = await store.getByPr({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'person' });
    const pressHit = await store.getByPr({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'press' });
    assert.strictEqual(personHit._id, merge._id);
    assert.strictEqual(pressHit._id, press._id);
  });

  test('a different headSha is a new event', async () => {
    await store.record(personMerge());
    await store.record(personMerge({ headSha: 'def5678' }));
    assert.strictEqual((await db.collection('close-out-events').find({}).toArray()).length, 2);
  });

  test('F2: stampDone records the Done outcome in place without a second row', async () => {
    await store.record(personMerge());
    const ok = await store.stampDone({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'person', doneAt: new Date('2026-07-03T00:00:00Z'), doneError: null });
    assert.ok(ok.doneAt);
    assert.strictEqual(ok.doneError, null);
    const failed = await store.stampDone({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'person', doneAt: null, doneError: 'provider down' });
    assert.strictEqual(failed.doneAt, null);
    assert.strictEqual(failed.doneError, 'provider down');
    assert.strictEqual((await db.collection('close-out-events').find({}).toArray()).length, 1);
  });

  test('an invalid event is not stored, returns null and does not throw', async () => {
    assert.strictEqual(await store.record(personMerge({ by: 'robot' })), null);
    assert.strictEqual(await store.record(undefined), null);
    assert.strictEqual((await db.collection('close-out-events').find({}).toArray()).length, 0);
  });

  test('a failing collection never throws: the unpersisted doc is still returned', async () => {
    const failing = new CloseOutEventsStore({
      collection: {
        findOne: async () => { throw new Error('db down'); },
        insertOne: async () => { throw new Error('db down'); },
      },
    });
    const doc = await failing.record(personMerge());
    assert.strictEqual(doc.by, 'person');
    assert.strictEqual(doc.prUrl, PR_URL);
  });
});

describe('CloseOutEventsStore reads', () => {
  let store;

  beforeEach(() => {
    store = new CloseOutEventsStore({ collection: harness.freshDb().collection('close-out-events') });
  });

  test('getByPr finds the idempotency key, scoped to the workspace', async () => {
    await store.record(personMerge());
    const found = await store.getByPr({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'person' });
    assert.strictEqual(found.by, 'person');
    assert.strictEqual(await store.getByPr({ urlKey: 'other', prUrl: PR_URL, headSha: 'abc1234', by: 'person' }), null);
  });

  test('N-f: findAnyByPr stays scoped to the workspace, so a press in one workspace never labels another workspace\'s merge', async () => {
    // Same repo, same PR URL, different workspace — the two-workspace-same-repo case.
    await store.record(pressEvent({ urlKey: 'ws-a', headSha: 'aaaaaaa' }));
    assert.strictEqual(await store.findAnyByPr({ urlKey: 'ws-b', prUrl: PR_URL, by: 'press' }), null);
    // Positive control: the press is found in its own workspace, at any head.
    const found = await store.findAnyByPr({ urlKey: 'ws-a', prUrl: PR_URL, by: 'press' });
    assert.strictEqual(found.urlKey, 'ws-a');
    assert.strictEqual(found.headSha, 'aaaaaaa');
    // The `by` filter is part of the key: no person event exists on this head.
    assert.strictEqual(await store.findAnyByPr({ urlKey: 'ws-a', prUrl: PR_URL, by: 'person' }), null);
  });

  test('listForIssue returns the task\'s events oldest-first', async () => {
    await store.record(pressEvent({ headSha: 'one' }));
    await new Promise(resolve => setTimeout(resolve, 3));
    await store.record(personMerge({ headSha: 'two' }));
    await store.record(personMerge({ issueIdentifier: 'LIN-99', headSha: 'three' }));
    const events = await store.listForIssue({ urlKey: 'ws', issueIdentifier: 'LIN-42' });
    assert.deepStrictEqual(events.map(e => e.headSha), ['one', 'two']);
  });

  test('a failing collection never throws: reads return null / empty', async () => {
    const failing = new CloseOutEventsStore({ collection: { find: () => { throw new Error('db down'); }, findOne: () => { throw new Error('db down'); } } });
    assert.strictEqual(await failing.getByPr({ urlKey: 'ws', prUrl: PR_URL, headSha: 'abc1234', by: 'person' }), null);
    assert.deepStrictEqual(await failing.listForIssue({ urlKey: 'ws', issueIdentifier: 'LIN-42' }), []);
  });
});

describe('CloseOutEventsStore.clear', () => {
  test('deletes only the named workspace\'s events (the test-only clear seam)', async () => {
    const store = new CloseOutEventsStore({ collection: harness.freshDb().collection('close-out-events') });
    await store.record(personMerge());
    await store.record(personMerge({ urlKey: 'other-ws', prUrl: 'https://github.com/JKershaw/LinearViewer/pull/77' }));
    assert.strictEqual(await store.clear('ws'), 1);
    assert.strictEqual((await store.listForIssue({ urlKey: 'other-ws', issueIdentifier: 'LIN-42' })).length, 1);
    assert.strictEqual(await store.clear(''), 0);
  });
});

describe('CloseOutEventsStore.hasMergedEvent (LIN-3395)', () => {
  let store;
  beforeEach(() => {
    store = new CloseOutEventsStore({ collection: harness.freshDb().collection('close-out-events') });
  });

  test('true on a stored merged event for that urlKey + prUrl, at any head and by anyone', async () => {
    await store.record(personMerge({ headSha: 'one' }));
    assert.strictEqual(await store.hasMergedEvent({ urlKey: 'ws', prUrl: PR_URL }), true);
  });

  test('false for another prUrl, another urlKey, and a non-merged (press) event', async () => {
    await store.record(personMerge());
    await store.record(pressEvent({ prUrl: 'https://github.com/JKershaw/LinearViewer/pull/78' }));
    assert.strictEqual(await store.hasMergedEvent({ urlKey: 'ws', prUrl: 'https://github.com/JKershaw/LinearViewer/pull/78' }), false);
    assert.strictEqual(await store.hasMergedEvent({ urlKey: 'ws', prUrl: 'https://github.com/JKershaw/LinearViewer/pull/79' }), false);
    assert.strictEqual(await store.hasMergedEvent({ urlKey: 'other-ws', prUrl: PR_URL }), false);
  });

  test('false on invalid input or a failing collection (never throws)', async () => {
    assert.strictEqual(await store.hasMergedEvent({ urlKey: '', prUrl: PR_URL }), false);
    assert.strictEqual(await store.hasMergedEvent(), false);
    const failing = new CloseOutEventsStore({ collection: { findOne: () => { throw new Error('db down'); } } });
    assert.strictEqual(await failing.hasMergedEvent({ urlKey: 'ws', prUrl: PR_URL }), false);
  });
});

describe('CloseOutEventsStore.findMergedByPr (LIN-3395)', () => {
  let store;
  beforeEach(() => {
    store = new CloseOutEventsStore({ collection: harness.freshDb().collection('close-out-events') });
  });

  test('returns the merged document for that urlKey + prUrl, at any head and by anyone', async () => {
    await store.record(pressEvent());
    await store.record(personMerge({ headSha: 'one' }));
    const found = await store.findMergedByPr({ urlKey: 'ws', prUrl: PR_URL });
    assert.strictEqual(found.merged, true);
    assert.strictEqual(found.by, 'person');
    assert.strictEqual(found.headSha, 'one');
  });

  test('null for another prUrl, another urlKey, and a press-only PR', async () => {
    await store.record(personMerge());
    await store.record(pressEvent({ prUrl: 'https://github.com/JKershaw/LinearViewer/pull/78' }));
    assert.strictEqual(await store.findMergedByPr({ urlKey: 'ws', prUrl: 'https://github.com/JKershaw/LinearViewer/pull/78' }), null);
    assert.strictEqual(await store.findMergedByPr({ urlKey: 'other-ws', prUrl: PR_URL }), null);
  });

  test('null on invalid input or a failing collection (never throws)', async () => {
    assert.strictEqual(await store.findMergedByPr(), null);
    const failing = new CloseOutEventsStore({ collection: { find: () => { throw new Error('db down'); }, findOne: () => { throw new Error('db down'); } } });
    assert.strictEqual(await failing.findMergedByPr({ urlKey: 'ws', prUrl: PR_URL }), null);
  });
});

describe('firstPressAt (LIN-3500)', () => {
  let store;
  let raw;
  beforeEach(() => {
    raw = harness.freshDb().collection('close-out-events');
    store = new CloseOutEventsStore({ collection: raw });
  });

  const doc = (id, accountId, by, at) => ({ ...pressEvent({ accountId }), _id: id, by, dispatchId: by === 'press' ? 'd-1' : null, at: new Date(at) });

  test('the earliest by:press time across the group; person, close-out and other accounts are ignored', async () => {
    await raw.insertMany([
      doc('1', 'a', 'person', '2026-01-01T00:00:00.000Z'),
      doc('2', 'a', 'press', '2026-01-03T00:00:00.000Z'),
      doc('3', 'b', 'press', '2026-01-02T00:00:00.000Z'),
      doc('4', 'c', 'press', '2026-01-01T12:00:00.000Z'),
      doc('5', null, 'press', '2026-01-01T06:00:00.000Z'),
    ]);
    assert.strictEqual(await store.firstPressAt({ accountIds: ['a', 'b'] }), '2026-01-02T00:00:00.000Z');
  });

  test('null when there is no press, or no usable id', async () => {
    await raw.insertOne(doc('1', 'a', 'person', '2026-01-01T00:00:00.000Z'));
    assert.strictEqual(await store.firstPressAt({ accountIds: ['a'] }), null);
    assert.strictEqual(await store.firstPressAt({ accountIds: [] }), null);
    assert.strictEqual(await store.firstPressAt({ accountIds: [null] }), null);
    assert.strictEqual(await store.firstPressAt(), null);
  });

  test('THROWS on a failing or missing collection, unlike the swallowing siblings', async () => {
    const failing = new CloseOutEventsStore({ collection: { find: () => { throw new Error('db down'); } } });
    await assert.rejects(() => failing.firstPressAt({ accountIds: ['a'] }), /db down/);
    await assert.rejects(() => new CloseOutEventsStore({}).firstPressAt({ accountIds: ['a'] }), /not available/);
  });
});

describe('CloseOutEventsStore.listMergedSince (LIN-4381)', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = Date.parse('2026-11-08T12:00:00Z');
  const daysAgo = n => new Date(NOW - n * DAY_MS);
  const pr = n => `https://github.com/JKershaw/LinearViewer/pull/${n}`;
  let store;
  beforeEach(() => {
    store = new CloseOutEventsStore({ collection: harness.freshDb().collection('close-out-events') });
  });

  test('returns merged events at or after `since`, newest first, as {prUrl, issueIdentifier, mergedAt} only', async () => {
    await store.record(personMerge({ prUrl: pr(1), issueIdentifier: 'LIN-1', prMergedAt: daysAgo(3) }));
    await store.record(personMerge({ prUrl: pr(2), issueIdentifier: 'LIN-2', by: 'close-out', prMergedAt: daysAgo(1) }));
    await store.record(personMerge({ prUrl: pr(3), issueIdentifier: 'LIN-3', prMergedAt: daysAgo(40) })); // before since
    const rows = await store.listMergedSince({ urlKey: 'ws', since: daysAgo(30) });
    assert.deepStrictEqual(rows, [
      { prUrl: pr(2), issueIdentifier: 'LIN-2', mergedAt: daysAgo(1).toISOString() },
      { prUrl: pr(1), issueIdentifier: 'LIN-1', mergedAt: daysAgo(3).toISOString() },
    ]);
  });

  test('the bound is inclusive at `since` (the $gte boundary)', async () => {
    await store.record(personMerge({ prUrl: pr(1), prMergedAt: daysAgo(30) }));
    const rows = await store.listMergedSince({ urlKey: 'ws', since: daysAgo(30) });
    assert.strictEqual(rows.length, 1);
  });

  test('skips a press (merged: false), an event with no forge merge time, and another workspace', async () => {
    await store.record(pressEvent({ prUrl: pr(1), prMergedAt: daysAgo(1) }));
    await store.record(personMerge({ prUrl: pr(2) })); // pre-LIN-3713 shape: no prMergedAt
    await store.record(personMerge({ urlKey: 'other', prUrl: pr(3), prMergedAt: daysAgo(1) }));
    assert.deepStrictEqual(await store.listMergedSince({ urlKey: 'ws', since: daysAgo(30) }), []);
    assert.strictEqual((await store.listMergedSince({ urlKey: 'other', since: daysAgo(30) })).length, 1);
  });

  test('a limit caps the read and keeps the newest; the cap never exceeds MERGED_SINCE_LIMIT', async () => {
    for (let n = 1; n <= 4; n += 1) {
      await store.record(personMerge({ prUrl: pr(n), issueIdentifier: `LIN-${n}`, prMergedAt: daysAgo(n) }));
    }
    const rows = await store.listMergedSince({ urlKey: 'ws', since: daysAgo(30), limit: 2 });
    assert.deepStrictEqual(rows.map(r => r.issueIdentifier), ['LIN-1', 'LIN-2']);
    let seenLimit;
    const spy = new CloseOutEventsStore({ collection: {
      find: () => ({ sort: () => ({ limit: (n) => { seenLimit = n; return { toArray: async () => [] }; } }) }),
    } });
    await spy.listMergedSince({ urlKey: 'ws', since: daysAgo(30), limit: MERGED_SINCE_LIMIT * 10 });
    assert.strictEqual(seenLimit, MERGED_SINCE_LIMIT);
  });

  test('never throws: a failing collection, a missing collection and bad input all answer []', async () => {
    const failing = new CloseOutEventsStore({ collection: { find: () => { throw new Error('db down'); } } });
    assert.deepStrictEqual(await failing.listMergedSince({ urlKey: 'ws', since: daysAgo(30) }), []);
    const rejecting = new CloseOutEventsStore({ collection: {
      find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => { throw new Error('db down'); } }) }) }),
    } });
    assert.deepStrictEqual(await rejecting.listMergedSince({ urlKey: 'ws', since: daysAgo(30) }), []);
    assert.deepStrictEqual(await new CloseOutEventsStore({}).listMergedSince({ urlKey: 'ws', since: daysAgo(30) }), []);
    assert.deepStrictEqual(await store.listMergedSince({ urlKey: '', since: daysAgo(30) }), []);
    assert.deepStrictEqual(await store.listMergedSince({ urlKey: 'ws', since: 'yesterday' }), []);
    assert.deepStrictEqual(await store.listMergedSince({ urlKey: 'ws', since: new Date(NaN) }), []);
  });
});
