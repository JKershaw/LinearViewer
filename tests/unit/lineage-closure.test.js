// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3365: `selectLineageCloses` (the pure rule) and its PARITY with the live
 * closers in `addFeedback`.
 *
 * The parity test is a REPLAY, not a final-state snapshot: it applies timed
 * events (mint, take, tagged post, terminal) in order against a real MangoDB
 * store with `Date` mocked, runs the live closers at each post, and compares the
 * closed set with `selectLineageCloses` over the CLOSERS-OFF final state of the
 * same script (stamped rows would otherwise be excluded as candidates). Asserts
 * `pure ⊆ live` and `live − pure ⊆ membership-unresolved` (equality on every
 * fixture whose anchors are readable, which is all of them).
 */
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { selectLineageCloses, TICKET_CLOSED_GRACE_MS, LINEAGE_CLOSE_REASONS } from '../../lib/lineage-closure.js';

const URL_KEY = 'acme';
const TOKEN = 'tok';
const at = (m) => new Date(Date.UTC(2026, 7, 1, 0, m, 0, 0));

const row = (id, o = {}) => ({
  _id: id, stepId: id, kind: 'wake', status: 'taken', dispatchedAt: at(1), resolvedAt: at(2),
  followUpTo: null, bookkeeping: null, feedback: [], ...o
});
const fb = (m, message, stepId) => ({ message, timestamp: at(m), ...(stepId ? { stepId: stepId } : {}) });
const ids = (sel) => sel.closes.map(c => c.id).sort();

describe('selectLineageCloses (pure)', () => {
  test('exports the shared constants', () => {
    assert.equal(typeof TICKET_CLOSED_GRACE_MS, 'number');
    assert.deepEqual([...LINEAGE_CLOSE_REASONS], ['handed-on', 'lineage-terminal', 'ticket-closed', 'superseded', 'blocker-cleared']);
  });

  test('lineage-terminal: closes earlier taken members, not later-dispatched / later-taken / stamped / non-member / no-root rows', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
      row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(3) }),
      row('after-dispatch', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(12), resolvedAt: at(13) }),
      row('taken-after', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(11) }),
      row('stamped', { kind: 'implementation', followUpTo: 'P', stepId: 'P', bookkeeping: { at: at(5) } }),
      row('other', { kind: 'implementation', stepId: 'Q' }),
      row('noroot', { kind: 'implementation', stepId: undefined })
    ];
    const sel = selectLineageCloses(rows);
    assert.deepEqual(ids(sel), ['beat']);
    assert.equal(sel.closes[0].reason, 'lineage-terminal');
    assert.deepEqual(sel.skippedIds['taken-after-event'], ['taken-after']);
  });

  test('a later [blocked] on the terminal row cannot hide its [done] (all entries scanned)', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, '[done] ok', 'P'), fb(4, '[blocked] again', 'P')] }),
      row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(1), resolvedAt: at(2) })
    ];
    assert.deepEqual(ids(selectLineageCloses(rows)), ['beat']);
  });

  test('[skipped] is not a lineage-closing terminal', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, '[skipped] human-continued session s (x)', 'P')] }),
      row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(1), resolvedAt: at(2) })
    ];
    assert.deepEqual(ids(selectLineageCloses(rows)), []);
  });

  test('handed-on: closes earlier kind:wake rows only, never a non-wake follow-up', () => {
    const rows = [
      row('old-wake', { dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(3, 'hb', 'R')] }),
      row('old-beat', { kind: 'implementation', followUpTo: 'old-wake', stepId: 'R', dispatchedAt: at(1), resolvedAt: at(2) }),
      row('new-wake', { dispatchedAt: at(5), resolvedAt: at(6), feedback: [fb(7, 'first tagged', 'R')] })
    ];
    const sel = selectLineageCloses(rows);
    assert.deepEqual(ids(sel), ['old-wake']);
    assert.equal(sel.closes[0].reason, 'handed-on');
  });

  test('lineage-terminal beats handed-on when both apply', () => {
    const rows = [
      row('old-wake', { dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(3, 'hb', 'R')] }),
      row('new-wake', { dispatchedAt: at(5), resolvedAt: at(6), feedback: [fb(7, 'first tagged', 'R'), fb(8, '[done] x', 'R')] })
    ];
    assert.equal(selectLineageCloses(rows).closes[0].reason, 'lineage-terminal');
  });

  test('own terminal as of T: a row that ended before the event is not closed; one that ends after is, flagged ownTerminalNow', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(9, '[done] ok', 'P')] }),
      row('ended-before', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(5, '[failed] x', 'P')] }),
      row('ends-after', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(10, '[done] late', 'P')] })
    ];
    const sel = selectLineageCloses(rows);
    // (P itself is legitimately closed by ended-before's [failed] at 5: it had no terminal yet.)
    assert.deepEqual(ids(sel), ['P', 'ends-after']);
    assert.equal(sel.closes.find(c => c.id === 'ends-after').ownTerminalNow, true);
    assert.ok(sel.skippedIds['terminal-after-event'].includes('ended-before'));
  });

  test('an unreadable anchor leaves the row open and counted (membership-unresolved)', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(9, '[done] ok', 'P')] }),
      row('orphan', { kind: 'implementation', followUpTo: 'missing-anchor', stepId: 'P', dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(12, 'hb', 'P')] })
    ];
    const sel = selectLineageCloses(rows);
    assert.deepEqual(ids(sel), []);
    assert.deepEqual(sel.skippedIds['membership-unresolved'], ['orphan']);
  });

  test('an event keyed by the event row root AT the event, not its later final root (N1)', () => {
    // X posts [done] untagged-at-first under root A, later re-roots to B. The
    // [done] at 5 belongs to A: it closes A's members, not B's.
    const rows = [
      row('X', { kind: 'implementation', stepId: 'B', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(1, 'hb', 'A'), fb(5, '[done] x'), fb(8, 'hb', 'B')] }),
      row('a-member', { kind: 'implementation', followUpTo: 'X', stepId: 'A', dispatchedAt: at(2), resolvedAt: at(3), feedback: [fb(3, 'hb', 'A')] }),
      row('b-member', { kind: 'implementation', followUpTo: 'X', stepId: 'B', dispatchedAt: at(2), resolvedAt: at(3), feedback: [fb(3, 'hb', 'B')] })
    ];
    assert.deepEqual(ids(selectLineageCloses(rows)), ['a-member']);
  });
});

describe('parity: live closers vs selectLineageCloses on replayed events (real MangoDB, mocked Date)', () => {
  let dbDir, client, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lineage-closure-parity-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  /** Apply a script of timed events; returns the history rows at the end. */
  async function run(script, closersOn) {
    const db = client.db(`parity_${counter++}`);
    const history = db.collection('dispatch-history');
    const store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
    if (!closersOn) store.closeLineageRows = async () => ({ ok: true, closedIds: [] });
    const minted = new Map();
    const log = console.log; const err = console.error; console.log = () => {}; console.error = () => {};
    mock.timers.enable({ apis: ['Date'], now: at(0) });
    try {
      for (const ev of script) {
        mock.timers.setTime(at(ev.t).getTime());
        if (ev.op === 'mint') {
          // seed as the store/factory write it: wake / no followUpTo -> own id; else anchor's root || followUpTo
          let seed = ev.id;
          if (ev.kind !== 'wake' && ev.followUpTo) {
            const anchor = await history.findOne({ _id: ev.followUpTo }) || minted.get(ev.followUpTo);
            seed = anchor?.stepId || ev.followUpTo;
          }
          minted.set(ev.id, { _id: ev.id, stepId: seed, kind: ev.kind, followUpTo: ev.followUpTo || null, dispatchedAt: at(ev.t) });
        } else if (ev.op === 'take') {
          const m = minted.get(ev.id);
          await history.insertOne({
            ...m, urlKey: URL_KEY, issueIdentifier: 'LIN-1', status: 'taken', resolvedAt: at(ev.t), feedback: [],
            bookkeeping: null, takenByTokenLabel: TOKEN, takenByTokenId: null
          });
        } else if (ev.op === 'post') {
          const r = await store.addFeedback(ev.id, URL_KEY, { message: ev.message, stepId: ev.root }, TOKEN);
          assert.ok(r?.success, `post ${ev.id}@${ev.t}`);
        }
      }
    } finally {
      mock.timers.reset();
      console.log = log; console.error = err;
    }
    return history.find({}).toArray();
  }

  async function parity(script) {
    const on = await run(script, true);
    const off = await run(script, false);
    const live = on.filter(r => r.bookkeeping).map(r => r._id).sort();
    const sel = selectLineageCloses(off);
    const pure = sel.closes.map(c => c.id).sort();
    const unresolved = new Set(sel.skippedIds['membership-unresolved']);
    for (const id of pure) assert.ok(live.includes(id), `pure ⊆ live: ${id} (live=${live}, pure=${pure})`);
    for (const id of live) assert.ok(pure.includes(id) || unresolved.has(id), `live − pure ⊆ unresolved: ${id}`);
    return { live, pure, sel, on };
  }

  const P = (extra = []) => [
    { op: 'mint', t: 0, id: 'P', kind: 'implementation' },
    { op: 'take', t: 0, id: 'P' },
    ...extra
  ];

  test('(i) queued-busy wake minted before the terminal, taken after, ends [blocked]: open under both', async () => {
    const { live } = await parity(P([
      { op: 'mint', t: 2, id: 'W', kind: 'wake', followUpTo: 'P' },
      { op: 'post', t: 3, id: 'P', message: '[done] shipped', root: 'P' },
      { op: 'take', t: 4, id: 'W' },
      { op: 'post', t: 5, id: 'W', message: '[blocked] need a human', root: 'P' }
    ]));
    assert.deepEqual(live, []);
  });

  test('(ii) wake dispatched before a successor but taken after its first post: open under both', async () => {
    const { live } = await parity(P([
      { op: 'mint', t: 2, id: 'W', kind: 'wake', followUpTo: 'P' },
      { op: 'mint', t: 3, id: 'S', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 4, id: 'S' },
      { op: 'post', t: 5, id: 'S', message: 'first tagged', root: 'P' },
      { op: 'take', t: 6, id: 'W' }
    ]));
    assert.deepEqual(live, []);
  });

  test('(iii) wake taken before the successor whose first tagged post comes after it: open under both', async () => {
    const { live } = await parity(P([
      { op: 'mint', t: 1, id: 'W', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 2, id: 'W' },
      { op: 'mint', t: 3, id: 'S', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 4, id: 'S' },
      { op: 'post', t: 5, id: 'S', message: 'first tagged', root: 'P' },
      { op: 'post', t: 7, id: 'W', message: 'late first tagged', root: 'P' }
    ]));
    assert.deepEqual(live, []);
  });

  test('(iv) the same wake tagged before the successor posts: closed under both (handed-on)', async () => {
    const { live, on } = await parity(P([
      { op: 'mint', t: 1, id: 'W', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 2, id: 'W' },
      { op: 'post', t: 3, id: 'W', message: 'first tagged', root: 'P' },
      { op: 'mint', t: 4, id: 'S', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 5, id: 'S' },
      { op: 'post', t: 6, id: 'S', message: 'first tagged', root: 'P' }
    ]));
    assert.deepEqual(live, ['W']);
    assert.equal(on.find(r => r._id === 'W').bookkeeping.reason, 'handed-on');
  });

  test('terminal closes an in-flight beat, and a wake chain collapses', async () => {
    const { live, sel } = await parity(P([
      { op: 'mint', t: 1, id: 'B', kind: 'implementation', followUpTo: 'P' },
      { op: 'take', t: 2, id: 'B' },
      { op: 'mint', t: 3, id: 'W', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 4, id: 'W' },
      { op: 'post', t: 5, id: 'W', message: 'tagged', root: 'P' },
      { op: 'post', t: 8, id: 'P', message: '[done] shipped', root: 'P' }
    ]));
    assert.deepEqual(live, ['B', 'W']);
    assert.equal(sel.closes.find(c => c.id === 'W').reason, 'lineage-terminal');
  });

  test('(m1) follow-up anchored on an unposted wake (seed = wake id): open when its first tagged post is after the terminal; closed when before', async () => {
    const base = [
      { op: 'mint', t: 1, id: 'W2', kind: 'wake', followUpTo: 'P' },
      { op: 'take', t: 2, id: 'W2' },
      { op: 'mint', t: 3, id: 'F', kind: 'implementation', followUpTo: 'W2' },
      { op: 'take', t: 4, id: 'F' }
    ];
    const open = await parity(P([...base,
      { op: 'post', t: 6, id: 'P', message: '[done] x', root: 'P' },
      { op: 'post', t: 8, id: 'F', message: 'first tagged after', root: 'P' }]));
    assert.ok(!open.live.includes('F'));
    const closed = await parity(P([...base,
      { op: 'post', t: 5, id: 'F', message: 'first tagged before', root: 'P' },
      { op: 'post', t: 6, id: 'P', message: '[done] x', root: 'P' }]));
    assert.ok(closed.live.includes('F'));
  });

  test('(m2) a row closed at T that later posts its own [done]: live closed it; pure lists it ownTerminalNow', async () => {
    const { live, sel } = await parity(P([
      { op: 'mint', t: 1, id: 'X', kind: 'implementation', followUpTo: 'P' },
      { op: 'take', t: 2, id: 'X' },
      { op: 'post', t: 3, id: 'X', message: 'tagged', root: 'P' },
      { op: 'post', t: 6, id: 'P', message: '[done] x', root: 'P' },
      { op: 'post', t: 7, id: 'X', message: '[done] mine', root: 'P' }
    ]));
    assert.deepEqual(live, ['X']);
    assert.equal(sel.closes.find(c => c.id === 'X').ownTerminalNow, true);
  });

  test('(m3/tie) a row taken in the same millisecond as the terminal stays open under both', async () => {
    const { live } = await parity(P([
      { op: 'mint', t: 1, id: 'Y', kind: 'implementation', followUpTo: 'P' },
      { op: 'take', t: 6, id: 'Y' },
      { op: 'post', t: 6, id: 'P', message: '[done] x', root: 'P' }
    ]));
    assert.deepEqual(live, []);
  });
});

// ── LIN-3456 (LIN-3453 C): characterization of the NaN-contract `toMs` ───────
// Written BEFORE the swap to lib/utils/time.js#toEpochMs and green on the old
// code. Junk is `undefined` (field absent) or 'not-a-date', NEVER `null`.
// Posture being pinned: the pure selector never closes what it cannot verify
// (fail closed), so a junk timestamp must never promote a row to a close.

describe('selectLineageCloses — junk timestamps fail closed (LIN-3456 characterization)', () => {
  const JUNK = [undefined, 'not-a-date'];

  test('a taken row whose resolvedAt is missing/junk is a taken-after-event miss, not a close candidate', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
        row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: junk })
      ];
      const sel = selectLineageCloses(rows);
      assert.deepEqual(ids(sel), [], `resolvedAt=${String(junk)} must not close`);
      assert.deepEqual(sel.skippedIds['taken-after-event'], ['beat']);
    }
  });

  test('control: the same row with a valid resolvedAt before the event is closed', () => {
    const rows = [
      row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
      row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(3) })
    ];
    assert.deepEqual(ids(selectLineageCloses(rows)), ['beat']);
  });

  test('a terminal entry with a junk timestamp is not an event (nothing closes)', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [{ message: '[done] ok', stepId: 'P', timestamp: junk }] }),
        row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(3) })
      ];
      assert.deepEqual(ids(selectLineageCloses(rows)), [], `timestamp=${String(junk)}`);
    }
  });

  test('a junk-timestamp tagged entry never becomes the row\'s root at the event (storedRootAt)', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
        row('c', {
          kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(4),
          feedback: [fb(3, 'hb', 'P'), { message: 'hb', stepId: 'OTHER', timestamp: junk }]
        })
      ];
      const sel = selectLineageCloses(rows);
      assert.deepEqual(ids(sel), ['c'], `timestamp=${String(junk)}: the valid entry still decides membership`);
    }
  });

  test('a junk-timestamp terminal entry on the candidate is not its own terminal as of the event (ownTerminalAt)', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
        row('c', {
          kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(4),
          feedback: [fb(3, 'hb', 'P'), { message: '[failed] x', timestamp: junk }]
        })
      ];
      const sel = selectLineageCloses(rows);
      assert.deepEqual(ids(sel), ['c'], `timestamp=${String(junk)}`);
      assert.equal(sel.closes[0].ownTerminalNow, true, 'the flag only reads the message');
    }
  });

  test('unresolved seed: a junk tagged-entry timestamp makes firstTaggedMs unusable, so no membership-unresolved miss is recorded', () => {
    // `c` points at an anchor that is not in `rows`, so its seed is unresolvable
    // and the "terminals before the first tagged entry" scan runs against
    // firstTaggedMs. Q's terminal at minute 4 predates c's valid first tagged
    // entry (minute 5), so the control records the miss; with a junk timestamp
    // there is no first-tagged bound and nothing is recorded.
    const rowsWith = (taggedTimestamp) => [
      row('Q', { kind: 'implementation', stepId: 'Q', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(4, '[done] ok', 'Q')] }),
      row('c', {
        kind: 'implementation', followUpTo: 'MISSING-ANCHOR', stepId: 'X', dispatchedAt: at(2), resolvedAt: at(3),
        feedback: [{ message: 'hb', stepId: 'X', timestamp: taggedTimestamp }]
      })
    ];
    const control = selectLineageCloses(rowsWith(at(5)));
    assert.deepEqual(control.skippedIds['membership-unresolved'], ['c'], 'control: valid first-tagged bound records the miss');
    for (const junk of JUNK) {
      const sel = selectLineageCloses(rowsWith(junk));
      assert.deepEqual(ids(sel), [], `timestamp=${String(junk)}`);
      assert.deepEqual(sel.skippedIds['membership-unresolved'], [], `timestamp=${String(junk)}: no miss without a first-tagged bound`);
    }
  });

  test('handed-on: a successor wake with a missing/junk dispatchedAt closes nothing', () => {
    for (const junk of JUNK) {
      const rows = [
        row('old-wake', { dispatchedAt: at(1), resolvedAt: at(2), feedback: [fb(3, 'hb', 'R')] }),
        row('new-wake', { dispatchedAt: junk, resolvedAt: at(6), feedback: [fb(7, 'first tagged', 'R')] })
      ];
      assert.deepEqual(ids(selectLineageCloses(rows)), [], `dispatchedAt=${String(junk)}`);
    }
  });

  test('a candidate with a missing/junk dispatchedAt is skipped outright', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
        row('beat', { kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: junk, resolvedAt: at(3) })
      ];
      const sel = selectLineageCloses(rows);
      assert.deepEqual(ids(sel), []);
      assert.equal(Object.values(sel.skippedIds).flat().includes('beat'), false, 'not even a recorded miss');
    }
  });

  // `null` coerces to 0 in `<`, `<=` and `Math.min`, so for ordinary (post-1970)
  // times an unguarded null is usually harmless. A pre-1970 clock is the one
  // input where it flips the answer, which makes the `!= null` guards observable.
  const early = (ms) => new Date(ms);

  test('a lone junk-timestamp tagged entry is not the row\'s root at the event (storedRootAt guard)', () => {
    for (const junk of JUNK) {
      const rows = [
        row('P', { kind: 'implementation', dispatchedAt: at(0), resolvedAt: at(0), feedback: [fb(3, 'hb', 'P'), fb(9, '[done] ok', 'P')] }),
        row('c', {
          kind: 'implementation', followUpTo: 'P', stepId: 'P', dispatchedAt: at(2), resolvedAt: at(4),
          feedback: [{ message: 'hb', stepId: 'OTHER', timestamp: junk }]
        })
      ];
      assert.deepEqual(ids(selectLineageCloses(rows)), ['c'], `timestamp=${String(junk)}: membership falls back to the seed`);
    }
  });

  test('handed-on: a junk successor dispatchedAt never bounds an earlier wake, even a pre-1970 one (bound guard)', () => {
    for (const junk of JUNK) {
      const rows = [
        row('old-wake', { dispatchedAt: early(-5000), resolvedAt: at(2), feedback: [fb(3, 'hb', 'R')] }),
        row('new-wake', { dispatchedAt: junk, resolvedAt: at(6), feedback: [fb(7, 'first tagged', 'R')] })
      ];
      assert.deepEqual(ids(selectLineageCloses(rows)), [], `dispatchedAt=${String(junk)}`);
    }
  });

  test('unresolved seed: a junk tagged timestamp disables the pre-first-tag scan, even for pre-1970 events (firstTaggedMs guard)', () => {
    const rowsWith = (taggedTimestamp) => [
      row('Q', { kind: 'implementation', stepId: 'Q', dispatchedAt: early(-20000), resolvedAt: early(-20000),
        feedback: [{ message: '[done] ok', stepId: 'Q', timestamp: early(-5000) }] }),
      row('c', {
        kind: 'implementation', followUpTo: 'MISSING-ANCHOR', stepId: 'X', dispatchedAt: early(-10000), resolvedAt: early(-9000),
        feedback: [{ message: 'hb', stepId: 'X', timestamp: taggedTimestamp }]
      })
    ];
    assert.deepEqual(selectLineageCloses(rowsWith(early(-1000))).skippedIds['membership-unresolved'], ['c'], 'control: a real first-tag bound records the miss');
    for (const junk of JUNK) {
      assert.deepEqual(selectLineageCloses(rowsWith(junk)).skippedIds['membership-unresolved'], [], `timestamp=${String(junk)}`);
    }
  });
});

describe('LIN-4670: the takeover predicates the closer, the selector and the instrument share', () => {
  test('takesOverTicket: a row that starts a root run on a ticket, and nothing else', async () => {
    const { takesOverTicket } = await import('../../lib/lineage-closure.js');
    const yes = [
      { kind: 'autopilot', issueIdentifier: 'LIN-1' },
      { kind: 'implementation', issueIdentifier: 'LIN-1' },
      { kind: 'plan', issueIdentifier: 'LIN-1', reportsTo: null, followUpTo: null }
    ];
    const no = [
      { kind: 'implementation', issueIdentifier: 'LIN-1', reportsTo: 'sup' },
      { kind: 'implementation', issueIdentifier: 'LIN-1', followUpTo: 'older' },
      { kind: 'autopilot', issueIdentifier: 'LIN-1', followUpTo: 'kick' },
      { kind: 'custom', issueIdentifier: 'LIN-1' },
      { kind: 'wake', issueIdentifier: 'LIN-1' },
      { kind: 'autopilot', issueIdentifier: null },
      null
    ];
    for (const r of yes) assert.equal(takesOverTicket(r), true, JSON.stringify(r));
    for (const r of no) assert.equal(takesOverTicket(r), false, JSON.stringify(r));
  });

  test('isStepRootRow: the row whose _id is its stepId (or a legacy row with none); never a wake, a follow-up or an abort', async () => {
    const { isStepRootRow } = await import('../../lib/lineage-closure.js');
    assert.equal(isStepRootRow({ _id: 'S', stepId: 'S', kind: 'autopilot' }), true);
    assert.equal(isStepRootRow({ _id: 'S', stepId: null, kind: 'implementation' }), true, 'pre-LIN-1468: its own root');
    assert.equal(isStepRootRow({ _id: 'W', stepId: 'S', kind: 'wake', followUpTo: 'S' }), false, 'a wake under the supervisor');
    assert.equal(isStepRootRow({ _id: 'W', stepId: 'W', kind: 'wake', followUpTo: 'S' }), false, 'an untagged wake still holds its own id');
    assert.equal(isStepRootRow({ _id: 'F', stepId: 'F', kind: 'custom', followUpTo: 'S' }), false, 'a follow-up');
    assert.equal(isStepRootRow({ _id: 'A', stepId: 'A', kind: 'custom', abort: true }), false, 'an abort row');
    assert.equal(isStepRootRow({ _id: 'X', stepId: 'S', kind: 'implementation' }), false, 'a member of another step');
  });
});

// ─── LIN-4670: replay of the take-time `superseded` closer ─────────────────────────────────────────────────────────

describe('LIN-4670 parity: the take-time superseded closer vs selectSupersededCloses over the closers-off rows (real MangoDB)', async () => {
  const { selectSupersededCloses } = await import('../../lib/lineage-closure.js');
  const S = await import('../fixtures/lin-4670-takeover-scenario.js');
  const KEY = 'lin-4670-replay';
  let dbDir, client, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lineage-closure-4670-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  /** Seed, then apply the ops in order (each a row added to the queue and taken); returns the history rows at the end. */
  async function run(docs, ops, closersOn) {
    const db = client.db(`replay4670_${counter++}`);
    const history = db.collection('dispatch-history');
    const store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
    if (!closersOn) store.closeLineageRows = async () => ({ ok: true, closedIds: [] });
    await S.seedHistory(history, docs);
    const ids = {};
    for (const op of ops) {
      await new Promise(r => setTimeout(r, 3)); // distinct take times
      // Beat 5: an op may only add (`queueOnly`), take a row added earlier (`take`), or post a marker (`post`).
      if (op.take) { assert.ok(await store.takeItem(ids[op.take], KEY), `take ${op.take}`); continue; }
      if (op.post) { await store.addFeedback(ids[op.post.to], KEY, { message: op.post.message }, null, null); continue; }
      const added = await store.addItem(KEY, { prompt: 'go', target: 'cli', issueIdentifier: S.TICKET, ...op.item }, { id: op.id });
      ids[op.id] = added._id;
      if (op.queueOnly) continue;
      assert.ok(await store.takeItem(added._id, KEY), `take ${op.id}`);
    }
    return { rows: await history.find({}).toArray(), ids };
  }

  async function parity(docs, ops) {
    const on = await run(docs, ops, true);
    const off = await run(docs, ops, false);
    const live = on.rows.filter(r => r.bookkeeping?.reason === 'superseded').map(r => r._id).sort();
    for (const r of on.rows.filter(x => x.bookkeeping?.reason === 'superseded')) assert.equal(r.bookkeeping.by, 'run-takeover');
    const sel = selectSupersededCloses(off.rows);
    const pure = sel.closes.map(c => c.id).sort();
    assert.deepEqual(pure, live, 'selectSupersededCloses over the closers-off rows equals what the take wrote');
    assert.equal(off.rows.filter(r => r.bookkeeping?.reason === 'superseded').length, 0, 'closers off wrote nothing');
    return { live, sel, on, off };
  }

  const kickoff = (id) => ({ id, item: { kind: 'autopilot', promptName: 'autopilot' } });

  test('LIN-4647\'s shape: the fresh kickoff closes the old supervisor\'s open rows, and the selector says the same', async () => {
    const { live, sel, off } = await parity(S.lin4647Docs({ urlKey: KEY }), [kickoff('fresh')]);
    assert.deepEqual(live, ['old-sup', 'old-wake-2']);
    const taker = off.rows.find(r => r._id === 'fresh');
    for (const c of sel.closes) {
      assert.equal(c.reason, 'superseded');
      assert.equal(c.stepId, 'old-sup');
      assert.equal(c.eventAtMs, taker.resolvedAt.getTime(), 'the event is the take');
    }
  });

  test('as of the take: a reply that resumes the old step AFTER the take does not hide the close (the final state reads working)', async () => {
    const { live } = await parity(S.lin4647Docs({ urlKey: KEY }), [
      kickoff('fresh'),
      { id: 'reply', item: { kind: 'custom', promptName: 'reply', followUpTo: 'old-wake-2', stepId: 'old-sup' } }
    ]);
    assert.deepEqual(live, ['old-sup', 'old-wake-2']);
  });

  test('ticket by the ROOT row: an epic supervisor waiting via a wake under the ticket is not selected; an older run\'s waiting worker on the ticket is', async () => {
    const docs = [...S.epicDocs({ urlKey: KEY }), ...S.waitingWorkerDocs({ urlKey: KEY }), ...S.lin4647Docs({ urlKey: KEY, issue: 'LIN-9999', prefix: 'other' })];
    const { live } = await parity(docs, [kickoff('fresh')]);
    assert.deepEqual(live, ['w-worker']);
  });

  test('two takeovers in a row: each row is closed once, at the first take', async () => {
    const { live, sel, off } = await parity(S.lin4647Docs({ urlKey: KEY }), [kickoff('fresh-1'), { id: 'fresh-2', item: { kind: 'implementation', promptName: 'implementation' } }]);
    assert.deepEqual(live, ['old-sup', 'old-wake-2']);
    const first = off.rows.find(r => r._id === 'fresh-1').resolvedAt.getTime();
    for (const c of sel.closes) assert.equal(c.eventAtMs, first);
  });

  test('a root run taken after its own child asked: the child is newer than the taker, so neither the take nor the selector closes it', async () => {
    const { live, off } = await parity([], [
      { id: 'anchor', queueOnly: true, item: { kind: 'autopilot', promptName: 'autopilot' } },
      { id: 'worker', queueOnly: true, item: { kind: 'implementation', promptName: 'implementation', reportsTo: 'anchor' } },
      { take: 'worker' },
      { post: { to: 'worker', message: '[blocked] need your decision on the auth flow' } },
      { take: 'anchor' }
    ]);
    assert.deepEqual(live, []);
    assert.equal(off.rows.find(r => r._id === 'worker')?.stepState, 'waiting', 'setup: the worker waits after the kickoff\'s take');
  });

  test('no takeover: a reportsTo child and a stage-kind follow-up close nothing, and the selector selects nothing', async () => {
    const { live } = await parity(S.lin4647Docs({ urlKey: KEY }), [
      { id: 'child', item: { kind: 'implementation', promptName: 'implementation', reportsTo: 'old-sup' } },
      { id: 'rework', item: { kind: 'implementation', promptName: 'implementation', followUpTo: 'old-build' } }
    ]);
    assert.deepEqual(live, []);
  });
});

// ─── LIN-4671: replay of the ticket-write `blocker-cleared` closer ─────────────────────────────────────────────────

describe('LIN-4671 parity: the blocker-cleared closer vs selectBlockerClearedCloses over the closers-off rows (real MangoDB)', async () => {
  const { selectBlockerClearedCloses, selectSupersededCloses } = await import('../../lib/lineage-closure.js');
  const { clearBlockedTickets } = await import('../../lib/ticket-close-closer.js');
  const S = await import('../fixtures/lin-4670-takeover-scenario.js');
  const KEY = 'lin-4671-replay';
  const C = S.TICKET;
  let dbDir, client, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lineage-closure-4671-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  /** The tracker: B blocks C, and B is terminal (the write). C's only declared blocker is B. */
  const relationsOf = async (issue) => (issue === 'LIN-B'
    ? { relations: { nodes: [{ type: 'blocks', relatedIssue: { identifier: C, state: { type: 'started' } } }] }, inverseRelations: { nodes: [] } }
    : { relations: { nodes: [] }, inverseRelations: { nodes: issue === C ? [{ type: 'blocks', issue: { identifier: 'LIN-B', state: { type: 'completed' } } }] : [] } });
  const noQuestions = { taskForTicket: async () => null, find: async () => [] };

  /** Seed, then B's terminal write at `atMs` (closers on: the real closer; off: its write stubbed). */
  async function run(docs, closersOn) {
    const db = client.db(`replay4671_${counter++}`);
    const history = db.collection('dispatch-history');
    const store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
    if (!closersOn) store.closeLineageRows = async () => ({ ok: true, closedIds: [] });
    await S.seedHistory(history, docs);
    const atMs = Date.now();
    const out = await clearBlockedTickets({ urlKey: KEY, ticket: { identifier: 'LIN-B', stateType: 'completed' }, readRelations: relationsOf, dispatchStore: store, recordsStore: noQuestions, now: atMs });
    assert.equal(out.failures, 0);
    return { rows: await history.find({}).toArray(), atMs, out };
  }

  async function parity(docs) {
    const on = await run(docs, true);
    const off = await run(docs, false);
    const live = on.rows.filter(r => r.bookkeeping?.reason === 'blocker-cleared').map(r => r._id).sort();
    for (const r of on.rows.filter(x => x.bookkeeping?.reason === 'blocker-cleared')) assert.equal(r.bookkeeping.by, 'blocker-closer');
    const sel = selectBlockerClearedCloses(off.rows, off.out.cleared.map(ticket => ({ ticket, atMs: off.atMs })));
    const pure = sel.closes.map(c => c.id).sort();
    assert.deepEqual(pure, live, 'selectBlockerClearedCloses over the closers-off rows equals what the write closed');
    assert.equal(off.rows.filter(r => r.bookkeeping?.reason === 'blocker-cleared').length, 0, 'closers off wrote nothing');
    return { live, sel, off };
  }

  test('LIN-4647\'s shape on C: the last blocker\'s write closes the old supervisor\'s open rows, and the selector says the same', async () => {
    const { live, sel, off } = await parity(S.lin4647Docs({ urlKey: KEY }));
    assert.deepEqual(live, ['old-sup', 'old-wake-2']);
    for (const c of sel.closes) {
      assert.equal(c.reason, 'blocker-cleared');
      assert.equal(c.stepId, 'old-sup');
      assert.equal(c.eventAtMs, off.atMs, 'the event is the write');
    }
  });

  test('ticket by the ROOT row: an epic supervisor waiting via a wake under C is not selected; an older run\'s waiting worker on C is', async () => {
    const docs = [...S.epicDocs({ urlKey: KEY }), ...S.waitingWorkerDocs({ urlKey: KEY }), ...S.lin4647Docs({ urlKey: KEY, issue: 'LIN-9999', prefix: 'other' })];
    const { live } = await parity(docs);
    assert.deepEqual(live, ['w-worker']);
  });

  test('no clearing, no close: the selector with no events selects nothing; superseded selection over the same rows is unchanged by the shared body', async () => {
    const off = await run(S.lin4647Docs({ urlKey: KEY }), false);
    assert.deepEqual(selectBlockerClearedCloses(off.rows, []).closes, []);
    assert.deepEqual(selectBlockerClearedCloses(off.rows, [{ ticket: 'LIN-OTHER', atMs: off.atMs }]).closes, []);
    assert.deepEqual(selectSupersededCloses(off.rows).closes, [], 'no takeover in these rows');
  });
});
