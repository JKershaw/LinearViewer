// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionsFeedCache } from '../../lib/sessions-feed-cache.js';

// A tick helper that lets queued microtasks (the background refresh) settle.
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('sessions-feed-cache: keyFor', () => {
  test('is order-independent over the workspace set', () => {
    const cache = createSessionsFeedCache();
    const a = cache.keyFor([{ urlKey: 'ws-b' }, { urlKey: 'ws-a' }]);
    const b = cache.keyFor([{ urlKey: 'ws-a' }, { urlKey: 'ws-b' }]);
    assert.equal(a, b);
  });

  test('different workspace sets get different keys', () => {
    const cache = createSessionsFeedCache();
    assert.notEqual(
      cache.keyFor([{ urlKey: 'ws-a' }]),
      cache.keyFor([{ urlKey: 'ws-a' }, { urlKey: 'ws-b' }])
    );
  });

  test('tolerates null/empty', () => {
    const cache = createSessionsFeedCache();
    assert.equal(cache.keyFor(), '');
    assert.equal(cache.keyFor([]), '');
  });

  test('a view discriminator namespaces the key, and omitting it is byte-identical to the legacy key (LIN-1194)', () => {
    const cache = createSessionsFeedCache();
    const ws = [{ urlKey: 'ws-a' }, { urlKey: 'ws-b' }];
    // Omitted/falsy view → the exact legacy key (existing Autopilot callers).
    assert.equal(cache.keyFor(ws), 'ws-a,ws-b');
    assert.equal(cache.keyFor(ws, undefined), 'ws-a,ws-b');
    // A view namespaces the entry so the two tabs never collide.
    assert.equal(cache.keyFor(ws, 'sessions'), 'sessions::ws-a,ws-b');
    assert.notEqual(cache.keyFor(ws), cache.keyFor(ws, 'sessions'));
  });
});

describe('sessions-feed-cache: get', () => {
  test('cold miss awaits the producer and caches the value', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    const produce = async () => { calls++; return ['v', calls]; };

    const first = await cache.get('k', produce);
    assert.deepEqual(first, ['v', 1]);
    assert.equal(calls, 1);

    // Within TTL: served from cache, producer not called again.
    const second = await cache.get('k', produce);
    assert.deepEqual(second, ['v', 1]);
    assert.equal(calls, 1, 'no re-scan within TTL');
  });

  test('concurrent cold callers collapse onto one production', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    let release;
    const gate = new Promise(r => { release = r; });
    const produce = async () => { calls++; await gate; return 'done'; };

    const p1 = cache.get('k', produce);
    const p2 = cache.get('k', produce);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1, 'done');
    assert.equal(r2, 'done');
    assert.equal(calls, 1, 'a burst of first polls triggers a single scan');
  });

  test('stale entry is served immediately while a single background refresh runs', async () => {
    let clock = 1000;
    const cache = createSessionsFeedCache({ ttlMs: 100, now: () => clock });
    let calls = 0;
    const produce = async () => { calls++; return `gen-${calls}`; };

    assert.equal(await cache.get('k', produce), 'gen-1');
    assert.equal(calls, 1);

    // Advance past the TTL: the next get returns the STALE value instantly and
    // kicks off exactly one background refresh.
    clock += 200;
    const stale = await cache.get('k', produce);
    assert.equal(stale, 'gen-1', 'stale value served immediately (no blocking)');

    await flush();
    assert.equal(calls, 2, 'one background refresh ran');

    // Subsequent get (still within the refreshed TTL) sees the new value.
    const refreshed = await cache.get('k', produce);
    assert.equal(refreshed, 'gen-2', 'background refresh updated the cache');
    assert.equal(calls, 2, 'no extra production for the fresh read');
  });

  test('only one background refresh is in flight at a time', async () => {
    let clock = 0;
    const cache = createSessionsFeedCache({ ttlMs: 10, now: () => clock });
    let calls = 0;
    let release;
    const produce = () => { calls++; return new Promise(r => { release = r; }); };

    // Prime cold (producer runs on a microtask, so flush before releasing it).
    const primed = cache.get('k', produce);
    await flush();
    release();
    await primed;
    assert.equal(calls, 1);

    // Go stale, then fire several reads before the refresh resolves.
    clock += 100;
    await cache.get('k', produce); // serves stale, starts refresh #2
    await flush();                 // let the background refresh invoke produce
    await cache.get('k', produce); // serves stale, refresh already in flight
    await cache.get('k', produce);
    assert.equal(calls, 2, 'concurrent stale reads share one refresh');
    release();
    await flush();
  });

  test('a failed cold production is not cached (next poll retries)', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    const produce = async () => { calls++; if (calls === 1) throw new Error('boom'); return 'ok'; };

    await assert.rejects(() => cache.get('k', produce), /boom/);
    // The failure was not cached: the next call retries from cold and succeeds.
    assert.equal(await cache.get('k', produce), 'ok');
    assert.equal(calls, 2);
  });

  test('a failed background refresh keeps serving the last good value', async () => {
    let clock = 0;
    const cache = createSessionsFeedCache({ ttlMs: 10, now: () => clock });
    let calls = 0;
    const produce = async () => { calls++; if (calls >= 2) throw new Error('refresh failed'); return 'good'; };

    assert.equal(await cache.get('k', produce), 'good');
    clock += 100;
    assert.equal(await cache.get('k', produce), 'good', 'stale-but-good served');
    await flush();
    assert.equal(calls, 2, 'refresh attempted');
    // Still serves the last good value despite the failed refresh.
    assert.equal(await cache.get('k', produce), 'good');
  });
});

describe('sessions-feed-cache: clear (LIN-799 test-reset seam)', () => {
  test('clearing a workspace forces a fresh production on the next get', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    const produce = async () => { calls++; return `gen-${calls}`; };
    const key = cache.keyFor([{ urlKey: 'ws-a' }]);

    assert.equal(await cache.get(key, produce), 'gen-1');
    assert.equal(await cache.get(key, produce), 'gen-1', 'served from cache within TTL');

    cache.clear('ws-a');
    assert.equal(await cache.get(key, produce), 'gen-2', 'cleared entry re-produces');
    assert.equal(calls, 2);
  });

  test('clear is scoped to entries whose workspace set includes the key', async () => {
    const cache = createSessionsFeedCache();
    const produce = async () => 'v';
    const keyA = cache.keyFor([{ urlKey: 'ws-a' }]);
    const keyAB = cache.keyFor([{ urlKey: 'ws-a' }, { urlKey: 'ws-b' }]);
    const keyC = cache.keyFor([{ urlKey: 'ws-c' }]);
    let aCalls = 0, abCalls = 0, cCalls = 0;
    await cache.get(keyA, async () => { aCalls++; return 'a'; });
    await cache.get(keyAB, async () => { abCalls++; return 'ab'; });
    await cache.get(keyC, async () => { cCalls++; return 'c'; });

    cache.clear('ws-a'); // drops keyA and keyAB (both include ws-a), leaves keyC

    await cache.get(keyA, async () => { aCalls++; return 'a'; });
    await cache.get(keyAB, async () => { abCalls++; return 'ab'; });
    await cache.get(keyC, async () => { cCalls++; return 'c'; });
    assert.equal(aCalls, 2, 'ws-a entry re-produced');
    assert.equal(abCalls, 2, 'ws-a∪ws-b entry re-produced');
    assert.equal(cCalls, 1, 'unrelated ws-c entry untouched');
  });

  test('clear invalidates a view-namespaced entry by its workspace set (LIN-1194)', async () => {
    const cache = createSessionsFeedCache();
    const ws = [{ urlKey: 'ws-a' }, { urlKey: 'ws-b' }];
    const autoKey = cache.keyFor(ws);
    const sessKey = cache.keyFor(ws, 'sessions');
    let autoCalls = 0, sessCalls = 0;
    await cache.get(autoKey, async () => { autoCalls++; return 'auto'; });
    await cache.get(sessKey, async () => { sessCalls++; return 'sess'; });

    cache.clear('ws-a'); // must drop BOTH the plain and the sessions-namespaced entry

    await cache.get(autoKey, async () => { autoCalls++; return 'auto'; });
    await cache.get(sessKey, async () => { sessCalls++; return 'sess'; });
    assert.equal(autoCalls, 2, 'autopilot entry re-produced');
    assert.equal(sessCalls, 2, 'sessions-namespaced entry also re-produced');
  });

  test('clear() with no argument drops every entry', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    const produce = async () => { calls++; return 'v'; };
    await cache.get('k1', produce);
    await cache.get('k2', produce);
    assert.equal(calls, 2);

    cache.clear();
    await cache.get('k1', produce);
    await cache.get('k2', produce);
    assert.equal(calls, 4, 'both entries re-produced after a full clear');
  });
});

describe('sessions-feed-cache: peek (LIN-3260, non-producing read)', () => {
  // peek() returns the last produced value WITHOUT producing — no cold scan, no
  // background refresh. The run page uses it to read the workspace-wide loop set
  // for `liveDispatchOnAnchor`; a producing get() there would re-introduce the
  // unscoped whole-workspace reconstruction LIN-1021/H12 forbids on the page.
  //
  // Stale-vs-fresh choice: peek returns a STALE-but-PRESENT entry, not only a
  // fresh one. The predicate it feeds (`liveDispatchOnAnchor`) turns a match into
  // `record` (no dispatch), so over-reporting "live" errs toward NOT offering a
  // duplicate dispatch; dropping a stale set would fall back to session scope and
  // could re-expose the race. Staleness stays bounded by the cache's existing
  // behaviour: the `rulings` entry is revalidated on the ~5s SWR `get` poll, and
  // `clear(urlKey)` drops it on any decision write.
  test('returns the warm value WITHOUT invoking the producer', async () => {
    const cache = createSessionsFeedCache();
    let calls = 0;
    await cache.get('k', async () => { calls++; return 'warm'; });
    assert.equal(cache.peek('k'), 'warm');
    assert.equal(calls, 1, 'peek never produces');
  });

  test('returns undefined on a cold miss WITHOUT producing', () => {
    const cache = createSessionsFeedCache();
    assert.equal(cache.peek('missing'), undefined);
  });

  test('returns a STALE-but-present value (never drops a previously-live set)', async () => {
    let clock = 1000;
    const cache = createSessionsFeedCache({ ttlMs: 100, now: () => clock });
    await cache.get('k', async () => 'live-set');
    clock += 60_000; // far past the TTL, and no get() has revalidated
    assert.equal(cache.peek('k'), 'live-set', 'a stale-but-present entry is still returned, not dropped');
  });

  test('clear(urlKey) drops the entry so peek returns undefined (bounded staleness)', async () => {
    const cache = createSessionsFeedCache();
    const key = cache.keyFor([{ urlKey: 'ws-a' }], 'rulings');
    await cache.get(key, async () => 'v');
    assert.equal(cache.peek(key), 'v');
    cache.clear('ws-a');
    assert.equal(cache.peek(key), undefined, 'clear bounds staleness');
  });

  test('does not surface a cold in-flight (pending) entry', async () => {
    const cache = createSessionsFeedCache();
    let release;
    const gate = new Promise(r => { release = r; });
    const pending = cache.get('k', async () => { await gate; return 'v'; });
    assert.equal(cache.peek('k'), undefined, 'a not-yet-produced (pending) entry peeks undefined');
    release();
    await pending;
  });
});
