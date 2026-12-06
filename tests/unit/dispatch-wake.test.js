// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for the up-chain wake auto-enqueue (LIN-826 / LIN-900 §5).
 *
 * Two layers:
 *  - PURE CORE: buildWakeFollowUp(child, feedback) → the parent-addressed wake
 *    follow-up descriptor, or null. Asserts the descriptor shape and the §5
 *    bubbling matrix: terminals + [blocked] ALWAYS bubble (any subscription level);
 *    [pending] (PENDING-external) bubbles on an `everything` edge, and on a leaf's
 *    `terminal-only` edge too (LIN-4027; a child autopilot's pause stays silent).
 *    Plus every structural null case (loop guard, self-skip, no parent edge).
 *  - EFFECT: the addFeedback seam in DispatchQueueStore resolves the up-chain edge
 *    from the ROOT subscribed dispatch (walking followUpTo) — NOT the possibly
 *    repointed / kind:'wake' feedback item (LIN-1059) — fires once per NEW wake
 *    event (each beat + the terminal), holds a terminal-scoped durable witness
 *    (`terminalWakeItems`, a per-edge SET keyed by the producing beat item's
 *    `doc._id` — LIN-1357) so a given beat item's terminal wakes at most once
 *    while a DISTINCT beat item sharing the same edge (a multi-beat stepper's
 *    `followUpTo`+`force` drip) still wakes again, and a wake follow-up never
 *    begets another wake (the structural kind:'wake' loop guard, trap #1).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildWakeFollowUp, classifyWake, wakeFingerprint } from '../../lib/dispatch-wake.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { DISPATCH_KINDS } from '../../lib/prompt-templates.js';
import { createMockCollection } from '../fixtures/mock-collection.js';

// A child dispatch: a parent edge (sessionId), a distinct id (not self), an
// ordinary kind, no followUpTo. `subscription` defaults to 'terminal-only' (the
// §6 default for an undeclared edge) unless a test overrides it.
function makeChild(overrides = {}) {
  return {
    id: 'child-1',
    reportsTo: 'parent-S1',
    subscription: 'terminal-only',
    kind: 'implementation',
    followUpTo: null,
    issueIdentifier: 'LIN-42',
    issueTitle: 'Do the thing',
    issueUrl: 'https://example.test/LIN-42',
    promptName: 'implementation',
    ...overrides
  };
}

const doneFeedback = [{ message: 'started' }, { message: '[done] shipped in 40s', timestamp: 't' }];

describe('buildWakeFollowUp — descriptor shape', () => {
  test('a sessioned + terminal child yields the parent-addressed wake', () => {
    const wake = buildWakeFollowUp(makeChild(), doneFeedback);
    assert.ok(wake, 'expected a descriptor');
    assert.equal(wake.followUpTo, 'parent-S1', 'addressed to the parent via the sessionId edge');
    assert.equal(wake.reportsTo, 'parent-S1', 'stays in the same session');
    assert.equal(wake.queueIfBusy, true, 'waits rather than fails if the parent is mid-judgment');
    assert.equal(wake.subscription, 'terminal-only', 'the emitted wake carries a schema-valid enum');
    assert.equal(wake.kind, 'wake', 'kind:wake is the structural loop guard');
    assert.equal(typeof wake.prompt, 'string');
    assert.ok(wake.prompt.includes('LIN-42'), 'carries the child identifier');
    assert.ok(wake.prompt.includes('[done] shipped in 40s'), 'carries the terminal outcome');
  });

  // LIN-1430 (S2), test 4: the pure builder still attaches no credential —
  // bootstrapToken provisioning stays in the STORE, never here. LIN-2121 added
  // the 7th key (`issueIdentifier`, the issue-scoping stamp); the shape is now
  // pinned at 7 so any FURTHER key (especially a credential) must be a
  // deliberate change to this witness.
  test('the descriptor is exactly 7 keys — issueIdentifier present, no bootstrapToken (LIN-1430/LIN-2121)', () => {
    const wake = buildWakeFollowUp(makeChild(), doneFeedback);
    assert.deepEqual(
      Object.keys(wake).sort(),
      ['followUpTo', 'issueIdentifier', 'kind', 'prompt', 'queueIfBusy', 'reportsTo', 'subscription'].sort()
    );
    assert.ok(!('bootstrapToken' in wake), 'the builder never sets bootstrapToken');
    assert.equal(wake.issueIdentifier, 'LIN-42', 'the builder stamps the issue-scoping field (LIN-2121)');
  });
});

describe('buildWakeFollowUp — the §5 bubbling matrix', () => {
  test('terminals + [blocked] ALWAYS bubble on a terminal-only edge', () => {
    for (const marker of ['done', 'complete', 'failed', 'aborted', 'blocked']) {
      const wake = buildWakeFollowUp(makeChild({ subscription: 'terminal-only' }), [{ message: `[${marker}] x` }]);
      assert.ok(wake, `[${marker}] should bubble on a terminal-only edge`);
    }
  });

  test('terminals + [blocked] ALSO bubble on an everything edge', () => {
    for (const marker of ['done', 'complete', 'failed', 'aborted', 'blocked']) {
      const wake = buildWakeFollowUp(makeChild({ subscription: 'everything' }), [{ message: `[${marker}] x` }]);
      assert.ok(wake, `[${marker}] should bubble on an everything edge`);
    }
  });

  test('an undeclared edge (subscription undefined) is treated as terminal-only — terminals still bubble', () => {
    // Under §6 an undeclared edge defaults to terminal-only; terminals always bubble.
    const wake = buildWakeFollowUp(makeChild({ subscription: undefined }), doneFeedback);
    assert.ok(wake, 'a terminal outcome bubbles even on an undeclared edge');
  });

  test('[pending] is SILENT for a child autopilot on a terminal-only edge (LIN-4027: a coordinator pause)', () => {
    assert.equal(
      buildWakeFollowUp(makeChild({ kind: 'autopilot', subscription: 'terminal-only' }), [{ message: '[pending] beat 1 done' }]),
      null,
      'a child autopilot pausing does not wake its coordinator on a terminal-only edge'
    );
    assert.equal(
      buildWakeFollowUp(makeChild({ kind: 'autopilot', subscription: undefined }), [{ message: '[pending] beat 1 done' }]),
      null,
      'and not on an undeclared (default terminal-only) edge'
    );
  });

  test('[pending] BUBBLES for a leaf worker on a terminal-only or undeclared edge, carrying its own words (LIN-4027)', () => {
    const pending = [{ message: '[pending] Not done — The orchestrator owes the next implementation session' }];
    for (const subscription of ['terminal-only', undefined]) {
      const wake = buildWakeFollowUp(makeChild({ kind: 'implementation', subscription }), pending);
      assert.ok(wake, `a leaf [pending] wakes its parent on subscription=${subscription}`);
      assert.ok(wake.prompt.includes('The orchestrator owes the next implementation session'), 'the wake carries the worker\'s own words');
      assert.match(wake.prompt, /if the child is waiting on you, do that step/, 'the wake tells the autopilot to act only if the child is waiting on it');
    }
  });

  test('every leaf kind wakes on [pending] over a terminal-only or undeclared edge (LIN-4027)', () => {
    // Every kind a worker can carry, minus the two that are never leaves: `autopilot`
    // (a coordinator, silent by design) and `wake` (the loop guard, always null).
    const leafKinds = DISPATCH_KINDS.filter(kind => kind !== 'autopilot' && kind !== 'wake');
    const pending = [{ message: '[pending] waiting on the parent' }];
    for (const kind of leafKinds) {
      for (const subscription of ['terminal-only', undefined]) {
        assert.ok(buildWakeFollowUp(makeChild({ kind, subscription }), pending), `${kind} on subscription=${subscription} wakes its parent`);
      }
    }
  });

  test('[pending] BUBBLES on an everything edge, labelled "paused (pending), not done" (LIN-843)', () => {
    const wake = buildWakeFollowUp(makeChild({ subscription: 'everything' }), [{ message: '[pending] beat 1 done, beats 2-4 remain' }]);
    assert.ok(wake, 'a [pending] child wakes its parent on an everything edge');
    assert.match(wake.prompt, /paused \(pending\), not done/i, 'the pause is labelled, not presented as a completion');
    assert.ok(!/terminal outcome/i.test(wake.prompt), 'a pause is not described as a terminal outcome');
    assert.ok(wake.prompt.includes('[pending] beat 1 done, beats 2-4 remain'), 'carries the pause detail');
  });

  test('a stepper warm-resume beat (everything, followUpTo) wakes — no followUpTo guard (LIN-843)', () => {
    // The push-rails stepper resumes its warm worker with followUpTo: ROOT and
    // declares the up-chain edge with subscription: 'everything'. That beat MUST
    // wake the orchestrator on every boundary, incl. [pending], not just the first.
    const beat = makeChild({ id: 'beat-2', subscription: 'everything', followUpTo: 'ROOT', reportsTo: 'orchestrator-S1' });
    const wake = buildWakeFollowUp(beat, [{ message: '[pending] beat 2 done' }]);
    assert.ok(wake, 'a subscribed follow-up beat wakes its orchestrator');
    assert.equal(wake.followUpTo, 'orchestrator-S1', 'addressed to the orchestrator via sessionId, not ROOT');
  });
});

describe('buildWakeFollowUp — loop-guard / null cases', () => {
  test('null when child is missing', () => {
    assert.equal(buildWakeFollowUp(null, doneFeedback), null);
    assert.equal(buildWakeFollowUp(undefined, doneFeedback), null);
  });

  test('a wake follow-up (kind:wake) → null — a wake cannot beget a wake (trap #1)', () => {
    // The loop guard is now the structural kind:'wake' field, checked FIRST —
    // because under §5 terminals always bubble, the old subscribe:false off-state
    // no longer exists. A wake follow-up is emitted kind:'wake', so feeding ITS
    // terminal event back through never produces another wake.
    const wakeItem = { id: 'wake-1', reportsTo: 'parent-S1', subscription: 'terminal-only', followUpTo: 'parent-S1', kind: 'wake' };
    assert.equal(buildWakeFollowUp(wakeItem, doneFeedback), null);
    // The guard holds even for an `everything` wake and even on a [pending] marker.
    const everythingWake = { id: 'wake-2', reportsTo: 'parent-S1', subscription: 'everything', kind: 'wake' };
    assert.equal(buildWakeFollowUp(everythingWake, [{ message: '[pending] x' }]), null);
  });

  test('no sessionId → null (no parent edge to wake)', () => {
    assert.equal(buildWakeFollowUp(makeChild({ reportsTo: null }), doneFeedback), null);
  });

  test('self (id === sessionId) → null — the run owner must not wake itself', () => {
    assert.equal(buildWakeFollowUp(makeChild({ id: 'parent-S1' }), doneFeedback), null);
    // also via _id (the history-doc id field)
    assert.equal(buildWakeFollowUp({ _id: 'parent-S1', reportsTo: 'parent-S1', subscription: 'terminal-only', kind: 'implementation' }, doneFeedback), null);
  });

  test('a CHILD autopilot (distinct parent sessionId) DOES wake its coordinator (LIN-813)', () => {
    // An autopilot acting as a coordinator dispatches one task-altitude child
    // autopilot per task with sessionId = the coordinator's id; the child MUST wake
    // the coordinator up-chain when it finishes. Terminals bubble on any edge.
    const childAp = makeChild({ id: 'child-ap', kind: 'autopilot', reportsTo: 'head-S1' });
    const wake = buildWakeFollowUp(childAp, doneFeedback);
    assert.ok(wake, 'a child autopilot wakes its dispatching coordinator');
    assert.equal(wake.followUpTo, 'head-S1', 'addressed to the coordinator via the sessionId edge');
    assert.equal(wake.kind, 'wake', 'the wake itself is kind:wake — the loop guard');
  });

  test("a coordinator's OWN kickoff never falls through — no sessionId, or sessionId === own id (LIN-813)", () => {
    // A top-level kickoff carries no parent edge → excluded by the sessionId guard.
    assert.equal(buildWakeFollowUp(makeChild({ kind: 'autopilot', reportsTo: null }), doneFeedback), null);
    // A run owner that stamped sessionId === its own id → excluded by the self-skip.
    assert.equal(buildWakeFollowUp(makeChild({ id: 'head-S1', kind: 'autopilot', reportsTo: 'head-S1' }), doneFeedback), null);
  });

  test('non-terminal feedback → null', () => {
    assert.equal(buildWakeFollowUp(makeChild(), [{ message: 'started' }, { message: '[working] still going' }]), null);
    assert.equal(buildWakeFollowUp(makeChild(), []), null);
  });

  test('an abort row (abort===true) → null even with a stamped sessionId (LIN-2078)', () => {
    // The abort item itself carries sessionId unconditionally (per the kickoff's
    // "stamp every dispatch" instruction), so without the guard this would mint
    // a redundant, content-free wake alongside the LIN-1471 child-row wake.
    const abortRow = makeChild({ abort: true });
    assert.equal(buildWakeFollowUp(abortRow, [{ message: '[aborted] cancelled by operator' }]), null);
  });

  test('an abort row rejected with [failed] (target already gone) ALSO → null — proves the guard is row-keyed, not marker-keyed (LIN-2078)', () => {
    // When an abort's target session is already gone, the runner posts
    // [failed], not [aborted]. A marker-keyed guard (checking for the literal
    // "[aborted]" text) would miss this case; the row-keyed `abort === true`
    // check catches it regardless of which terminal marker lands.
    const abortRow = makeChild({ abort: true });
    assert.equal(buildWakeFollowUp(abortRow, [{ message: '[failed] no live session to resume' }]), null);
    // Sanity: the identical marker on a NON-abort row still bubbles normally —
    // proving the exclusion is keyed on `abort`, not on the `[failed]` text.
    assert.ok(buildWakeFollowUp(makeChild({ abort: false }), [{ message: '[failed] no live session to resume' }]),
      'a plain (non-abort) child that failed still wakes its parent');
  });
});

// ── EFFECT: the addFeedback seam ──────────────────────────────────────────────

const URL_KEY = 'acme';
const drain = () => new Promise(resolve => setImmediate(resolve));

function makeStore() {
  const collection = createMockCollection();
  const historyCollection = createMockCollection();
  const store = new DispatchQueueStore({ collection, historyCollection });
  return { store, collection, historyCollection };
}

// Count every wake dispatch ever created (kind:'wake'), across BOTH the active
// queue and history — a taken wake is archived out of the active collection, so
// counting only `active` would under-count after a take.
function wakeItems(collection, historyCollection) {
  const active = collection._docs.filter(d => d.kind === 'wake');
  const archived = historyCollection ? historyCollection._docs.filter(d => d.kind === 'wake') : [];
  return [...active, ...archived];
}

async function takenChild(store, overrides = {}) {
  const child = await store.addItem(URL_KEY, {
    prompt: 'do the thing',
    kind: 'implementation',
    issueIdentifier: 'LIN-42',
    reportsTo: 'parent-S1',
    subscription: 'everything',
    ...overrides
  });
  await store.takeItem(child._id, URL_KEY, 'token-a');
  return child;
}

describe('addFeedback wake enqueue (effect + once-only)', () => {
  test('a terminal wake event on a sessioned child enqueues exactly one parent-addressed wake', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    const res = await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped' }, 'token-a');
    await drain();

    assert.ok(res && res.success);
    const wakes = wakeItems(collection, historyCollection);
    assert.equal(wakes.length, 1, 'exactly one wake enqueued');
    assert.equal(wakes[0].followUpTo, 'parent-S1');
    assert.equal(wakes[0].reportsTo, 'parent-S1'); // LIN-4626: stored as `reportsTo` (the raw row no longer carries `sessionId`)
    assert.equal(wakes[0].queueIfBusy, true);
    assert.equal(wakes[0].subscription, 'terminal-only', 'the emitted wake carries a schema-valid enum');
  });

  test('a [pending] pause on an `everything` child enqueues exactly one parent wake, labelled paused-not-done (LIN-843)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    const res = await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 1 done, task not done' }, 'token-a');
    await drain();

    assert.ok(res && res.success);
    const wakes = wakeItems(collection, historyCollection);
    assert.equal(wakes.length, 1, 'a pause wakes the parent exactly once on an everything edge');
    assert.equal(wakes[0].followUpTo, 'parent-S1');
    assert.match(wakes[0].prompt, /paused \(pending\), not done/i, 'the wake says paused, not done');
  });

  test('terminal-scoped once-only: a SECOND terminal event does NOT enqueue a second wake (LIN-1059)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[done] first' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[done] still done, re-reported' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 1, 'still exactly one wake despite a second terminal event');

    // The durable terminal witness is on the edge (here == child) history doc — a
    // terminal-scoped signal ("the parent WAS told the child terminated"), NOT the
    // old generic one-wake-ever `wakeEnqueued`. It is a SET keyed by the producing
    // item id (LIN-1357), so re-reports from the same item are what suppress here.
    const childDoc = await store.historyCollection.findOne({ _id: child._id });
    assert.ok((childDoc.terminalWakeItems || []).includes(child._id));
  });

  test('a terminal-only child DOES wake on a terminal (previously-silent edge now wakes, §5)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // Under §5, terminals bubble regardless of subscription — a terminal-only
    // (undeclared-default) edge that was silent under the old boolean now wakes.
    const child = await takenChild(store, { subscription: 'terminal-only' });

    await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 1, 'a terminal bubbles on a terminal-only edge');
  });

  test('a child autopilot on a terminal-only edge does NOT wake on [pending] (LIN-4027 guard), and its later terminal still wakes once', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store, { kind: 'autopilot', subscription: 'terminal-only' });

    await store.addFeedback(child._id, URL_KEY, { message: '[pending] paused' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 0, 'a child autopilot pause is silent on a terminal-only edge');
    // And the guard is NOT burned — a later terminal still wakes once.
    await store.addFeedback(child._id, URL_KEY, { message: '[done] now done' }, 'token-a');
    await drain();
    assert.equal(wakeItems(collection, historyCollection).length, 1, 'the later terminal still bubbles');
  });

  test('a leaf worker [pending] on a CI follow-up of a terminal-only edge wakes the autopilot with the worker\'s words (LIN-4027 incident shape)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const worker = await takenChild(store, { kind: 'implementation', subscription: 'terminal-only' });
    // The incident: the worker's hand-back is posted on a CI follow-up that resolves to the worker's edge.
    const ciFollowUp = await store.addItem(URL_KEY, {
      prompt: 'CI finished on PR #2182: passing',
      kind: 'custom',
      followUpTo: worker._id,
      issueIdentifier: 'LIN-42'
    });
    await store.takeItem(ciFollowUp._id, URL_KEY, 'token-a');

    await store.addFeedback(ciFollowUp._id, URL_KEY, { message: '[pending] Not done — The orchestrator owes the next implementation session' }, 'token-a');
    await drain();

    const wakes = wakeItems(collection, historyCollection);
    assert.equal(wakes.length, 1, 'exactly one wake to the autopilot');
    assert.equal(wakes[0].followUpTo, 'parent-S1', 'addressed to the autopilot via the worker\'s sessionId edge');
    assert.ok(wakes[0].prompt.includes('The orchestrator owes the next implementation session'), 'the wake carries the worker\'s own words');
    assert.ok(wakes[0].prompt.includes('paused (pending), not done'), 'the pause is labelled, not presented as a completion');
  });

  test('a top-level kickoff (kind:autopilot, no parent sessionId) never self-enqueues a wake', async () => {
    const { store, collection, historyCollection } = makeStore();
    // A top-level coordinator/head kickoff carries no parent edge (sessionId
    // defaults null), so even a terminal outcome produces no wake — there is no one
    // up-chain to wake.
    const kickoff = await store.addItem(URL_KEY, {
      prompt: 'orchestrate', kind: 'autopilot', issueIdentifier: 'LIN-1'
    });
    await store.takeItem(kickoff._id, URL_KEY, 'token-a');

    await store.addFeedback(kickoff._id, URL_KEY, { message: '[done] run complete' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 0, 'a parent-less kickoff produces no wake');
  });

  test('a CHILD autopilot (kind:autopilot, sessioned to a distinct coordinator) wakes it exactly once (LIN-813)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // The coordinator slice: an autopilot dispatches a task-altitude child autopilot
    // with its own id as sessionId + subscription:'everything'. When the child
    // terminates it must wake the coordinator up-chain.
    const childAp = await store.addItem(URL_KEY, {
      prompt: 'drive LIN-2', kind: 'autopilot', issueIdentifier: 'LIN-2',
      reportsTo: 'head-S1', subscription: 'everything'
    });
    await store.takeItem(childAp._id, URL_KEY, 'token-a');

    await store.addFeedback(childAp._id, URL_KEY, { message: '[done] task landed' }, 'token-a');
    await drain();

    const wakes = wakeItems(collection, historyCollection);
    assert.equal(wakes.length, 1, 'the child autopilot wakes its coordinator exactly once');
    assert.equal(wakes[0].followUpTo, 'head-S1', 'addressed up-chain to the coordinator');
    assert.equal(wakes[0].kind, 'wake', 'the wake is kind:wake — the loop guard');
  });

  test('a plain non-sessioned manual dispatch produces no wake (no parent edge)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // No sessionId — an ordinary manual dispatch has no parent to wake.
    const manual = await store.addItem(URL_KEY, { prompt: 'manual job', kind: 'implementation', issueIdentifier: 'LIN-9' });
    await store.takeItem(manual._id, URL_KEY, 'token-a');

    await store.addFeedback(manual._id, URL_KEY, { message: '[done] finished' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 0);
  });

  test('a non-terminal heartbeat does not enqueue and does not burn the guard', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[working] heartbeat' }, 'token-a');
    await drain();
    assert.equal(wakeItems(collection, historyCollection).length, 0, 'no wake for a heartbeat');

    const childDoc = await store.historyCollection.findOne({ _id: child._id });
    assert.ok(!(childDoc.terminalWakeItems || []).includes(child._id), 'terminal witness not set by a non-terminal event');

    // A later terminal event still wakes once.
    await store.addFeedback(child._id, URL_KEY, { message: '[done] now done' }, 'token-a');
    await drain();
    assert.equal(wakeItems(collection, historyCollection).length, 1);
  });

  test('the enqueued wake follow-up itself never produces a second wake (structural kind:wake loop guard)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped' }, 'token-a');
    await drain();
    const [wake] = wakeItems(collection, historyCollection);
    assert.ok(wake, 'a wake was enqueued');
    assert.equal(wake.kind, 'wake');

    // Drive the wake item through the same lifecycle and terminate IT.
    await store.takeItem(wake._id, URL_KEY, 'token-b');
    await store.addFeedback(wake._id, URL_KEY, { message: '[done] parent reacted' }, 'token-b');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 1, 'the wake did not beget another wake');
  });
});

// ── LIN-1059: edge ownership survives a follow-up repoint ─────────────────────
//
// The confirmed failure mode: a subscribed stepper child is resumed via an
// incoming follow-up, so the runner repoints itemMetadata.itemId onto that
// follow-up item and ALL later feedback — including the stepper's terminal —
// lands on it, not on the edge-bearing root dispatch. Under the old
// `buildWakeFollowUp(doc, …)` seam the terminal was swallowed (the repointed
// item is kind:'wake' and/or carries the wrong sessionId) and the parent
// orchestrator hung forever. The fix resolves the edge from the ROOT dispatch.
describe('addFeedback wake — edge ownership across a follow-up repoint (LIN-1059)', () => {
  // Build the exact three-item topology from the ticket, in history:
  //   ROOT stepper dispatch  (kind:autopilot, edge → grandparent, everything)
  //   grandchild wake item   (kind:wake, followUpTo=ROOT, sessionId=ROOT) ← repoint target
  // The stepper's session is resumed onto the wake item, so its terminal is
  // POSTed there. Returns { rootId, repointId }.
  async function seedRepointTopology(store, { rootSub = 'everything' } = {}) {
    const GRANDPARENT = 'grandparent-S1';
    const root = await store.addItem(URL_KEY, {
      prompt: 'stepper for LIN-1046', kind: 'autopilot', issueIdentifier: 'LIN-1046',
      reportsTo: GRANDPARENT, subscription: rootSub
    });
    await store.takeItem(root._id, URL_KEY, 'token-a');

    // A grandchild's wake addressed to the stepper (followUpTo + sessionId = ROOT),
    // which the runner uses to resume the stepper — the repoint target.
    const repoint = await store.addItem(URL_KEY, {
      prompt: 'grandchild wake', kind: 'wake', issueIdentifier: 'LIN-1046',
      followUpTo: root._id, reportsTo: root._id, subscription: 'terminal-only'
    });
    await store.takeItem(repoint._id, URL_KEY, 'token-b');

    return { rootId: root._id, repointId: repoint._id, grandparent: GRANDPARENT };
  }

  // Count only the up-chain wakes addressed to a given parent — the seed grandchild
  // `kind:'wake'` item (the repoint target) is itself a wake doc, so a raw
  // wakeItems() count would include it; the real up-chain wakes are the ones
  // addressed to the grandparent.
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  test('the stepper terminal, POSTed to the repointed kind:wake item, wakes the GRANDPARENT via the root edge', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { rootId, repointId, grandparent } = await seedRepointTopology(store);

    // The stepper's own terminal lands on the repointed item (post-repoint ownership).
    await store.addFeedback(repointId, URL_KEY, { message: '[done] LIN-1046 merged 6db03c9' }, 'token-b');
    await drain();

    const wakes = wakesTo(collection, historyCollection, grandparent);
    assert.equal(wakes.length, 1, 'the terminal is NOT swallowed — one wake bubbles up-chain');
    assert.equal(wakes[0].followUpTo, grandparent, 'addressed to the GRANDPARENT (root edge), not the repointed sessionId');
    assert.equal(wakes[0].reportsTo, grandparent); // LIN-4626: stored as `reportsTo` (the raw row no longer carries `sessionId`)
    assert.ok(wakes[0].prompt.includes('LIN-1046'), 'carries the stepper child identifier from the root dispatch');

    // The honest terminal witness lands on the EDGE (root) doc, not the repoint item
    // — keyed by the PRODUCING item id (the repointed item that actually received
    // this feedback), not a bare boolean (LIN-1357).
    const rootDoc = await store.historyCollection.findOne({ _id: rootId });
    assert.ok((rootDoc.terminalWakeItems || []).includes(repointId), 'the terminal-delivered witness is on the root edge doc, keyed by the producing (repointed) item');
    const repointDoc = await store.historyCollection.findOne({ _id: repointId });
    assert.ok(!repointDoc.terminalWakeItems, 'not marked on the repointed feedback item itself');
  });

  test('pre-repoint vs post-repoint ownership: a beat on the root, then the terminal on the repoint, both reach the grandparent', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { rootId, repointId, grandparent } = await seedRepointTopology(store);

    // PRE-repoint: the beat-1 [pending] is posted while ownership is still the root
    // dispatch — bubbles on the everything edge (the one wake that got through in
    // the real run).
    await store.addFeedback(rootId, URL_KEY, { message: '[pending] beat 1/3 done, standing by' }, 'token-a');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, grandparent).length, 1, 'the pre-repoint pending beat wakes the grandparent');

    // POST-repoint: the terminal is posted to the repointed item — under the old
    // code this was silently lost; now it still bubbles to the grandparent.
    await store.addFeedback(repointId, URL_KEY, { message: '[done] all beats complete' }, 'token-b');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, grandparent).length, 2, 'the post-repoint terminal ALSO wakes the grandparent (the fixed edge)');
  });

  test('an `everything` edge wakes on EVERY beat + the terminal — the once-ever cap is gone (LIN-1059 secondary)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // All feedback stays on the root here (no repoint) to isolate the dedup change:
    // multiple beats plus the terminal must each wake, where the old one-wake-ever
    // `wakeEnqueued` would have suppressed everything after beat 1.
    const child = await takenChild(store, { subscription: 'everything' });

    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 1 done' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 2 done' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 3 done' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[done] task complete' }, 'token-a');
    await drain();

    assert.equal(wakeItems(collection, historyCollection).length, 4, 'three beats + the terminal each wake the parent');
  });

  test('a later non-wake heartbeat never re-fires the last wake event (per-event firing)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store, { subscription: 'everything' });

    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 1 done' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[working] still grinding' }, 'token-a');
    await drain();

    // Only the pending fired; the heartbeat did not re-fire the (still-last) pending.
    assert.equal(wakeItems(collection, historyCollection).length, 1, 'the heartbeat did not re-fire the earlier pending wake');
  });
});

// ── LIN-1165: up-chain wake self-loop guard ──────────────────────────────────
//
// The kind:'wake' loop guard was applied only to the RESOLVED edge doc, so
// `_resolveEdgeDoc` walking PAST a kind:'wake' feedback item to a real root
// dispatch defeated it: a session executing a RECEIVED wake and posting its own
// terminal could mint a fresh wake back into itself (the self-loop). The fix
// applies the guard to the ORIGINAL feedback `doc` (the self-termination shape)
// AND rejects any mint whose `followUpTo` points back at the feedback doc — while
// staying SELECTIVE so LIN-1059's repoint edge (a subscribed child's outcome
// riding on a kind:'wake' carrier) still bubbles to its DISTINCT ancestor.
describe('addFeedback wake — LIN-1165 self-loop guard', () => {
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  // The exact LIN-1165 self-loop topology. A received wake item W (the doc that
  // RECEIVES the terminal feedback) whose followUpTo resolves to a REAL root R —
  // so `_resolveEdgeDoc` walks PAST W (the bug: the kind:'wake' guard is defeated)
  // — and R's own edge points back at W (`R.reportsTo === W._id`). Under the old
  // `buildWakeFollowUp(edgeDoc, …)` seam this minted a wake addressed to W: a
  // self-loop back into the producing item. Returns { wakeId, rootId }.
  async function seedSelfLoopTopology(store) {
    const root = await store.addItem(URL_KEY, {
      prompt: 'root that loops back onto the wake', kind: 'autopilot', issueIdentifier: 'LIN-1165'
    });
    await store.takeItem(root._id, URL_KEY, 'token-r');
    const wake = await store.addItem(URL_KEY, {
      prompt: 'received wake, now finishing', kind: 'wake', issueIdentifier: 'LIN-1165',
      followUpTo: root._id, reportsTo: root._id, subscription: 'terminal-only'
    });
    await store.takeItem(wake._id, URL_KEY, 'token-w');
    // Close the loop on the resolved edge: R's own session points back at W, so the
    // OLD seam (guard on edgeDoc, not doc) would mint a wake addressed to W.
    await store.historyCollection.updateOne({ _id: root._id }, { $set: { reportsTo: wake._id } }); // LIN-4626: the stored key
    return { wakeId: wake._id, rootId: root._id };
  }

  test('CASE 1 — a received wake posting its own terminal does NOT self-loop a fresh wake back into the producing session (kind:wake guard no longer defeated by _resolveEdgeDoc)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { wakeId } = await seedSelfLoopTopology(store);

    const res = await store.addFeedback(wakeId, URL_KEY, { message: '[done] cross-check complete' }, 'token-w');
    await drain();

    assert.ok(res && res.success, 'the terminal feedback is recorded and the session finalizes');
    // No wake addressed back into the producing item — the self-loop is broken.
    // (On the pre-fix code the resolved root R minted a wake with followUpTo === W.)
    assert.equal(wakesTo(collection, historyCollection, wakeId).length, 0,
      'no fresh wake is minted back into the producing wake item');
  });

  test('CASE 2 — a stale/superseded terminal on an already-handled edge does NOT re-deliver a wake (same-item one-shot, LIN-1357)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store, { kind: 'implementation', subscription: 'terminal-only' });

    await store.addFeedback(child._id, URL_KEY, { message: '[done] merged abc123' }, 'token-a');
    await drain();
    assert.equal(wakeItems(collection, historyCollection).length, 1, 'the terminal fires exactly one wake');

    // A stale / superseded re-report from the SAME producing item on the
    // already-witnessed edge — this is the case the per-item witness must still
    // suppress (distinguishing it from a DISTINCT item on the same edge, which
    // must wake — see the LIN-1357 regression block below).
    await store.addFeedback(child._id, URL_KEY, { message: '[done] merged abc123 (re-reported)' }, 'token-a');
    await drain();
    assert.equal(wakeItems(collection, historyCollection).length, 1,
      'no second wake for the same item re-reporting on the already-handled edge');

    const childDoc = await store.historyCollection.findOne({ _id: child._id });
    assert.ok((childDoc.terminalWakeItems || []).includes(child._id), 'the edge carries the one-shot terminal witness for this producing item');
  });

  test('LIN-1059 PIN — a genuine NON-wake child terminal (kind:implementation) STILL bubbles a wake to the parent (fix is selective, not blanket kind:wake suppression)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // The fix must not re-sever genuine wakes. A real child terminal (a non-wake
    // kind) still mints its up-chain wake exactly as before.
    const child = await takenChild(store, { kind: 'implementation', subscription: 'terminal-only' });

    await store.addFeedback(child._id, URL_KEY, { message: '[done] LIN-42 shipped' }, 'token-a');
    await drain();

    const wakes = wakeItems(collection, historyCollection);
    assert.equal(wakes.length, 1, 'a real child terminal still wakes its parent');
    assert.equal(wakes[0].followUpTo, 'parent-S1', 'bubbles up-chain to the orchestrator — not severed');
  });

  test('LIN-1059 PIN — a subscribed-stepper beat riding on a kind:wake repoint carrier STILL bubbles up-chain (the fix did not re-sever the repointed edge)', async () => {
    const { store, collection, historyCollection } = makeStore();
    // LIN-1059 ("wake edge severed by follow-up itemId repoint") topology: a stepper
    // ROOT (edge → grandparent, everything) is resumed via an incoming grandchild
    // wake (kind:'wake', followUpTo/sessionId = ROOT) onto which the runner repoints
    // ownership. A subscribed [pending] beat now lands on that kind:'wake' carrier.
    // The LIN-1165 doc-level kind:'wake' guard must NOT suppress it, because
    // _resolveEdgeDoc resolves to the DISTINCT root whose edge points at the
    // grandparent — a blanket `doc.kind === 'wake'` skip would re-sever this wake.
    const GP = 'grandparent-S1';
    const root = await store.addItem(URL_KEY, {
      prompt: 'stepper for LIN-1046', kind: 'autopilot', issueIdentifier: 'LIN-1046',
      reportsTo: GP, subscription: 'everything'
    });
    await store.takeItem(root._id, URL_KEY, 'token-a');
    const repoint = await store.addItem(URL_KEY, {
      prompt: 'grandchild wake (resume target)', kind: 'wake', issueIdentifier: 'LIN-1046',
      followUpTo: root._id, reportsTo: root._id, subscription: 'terminal-only'
    });
    await store.takeItem(repoint._id, URL_KEY, 'token-b');

    await store.addFeedback(repoint._id, URL_KEY, { message: '[pending] beat 2/4 done, standing by' }, 'token-b');
    await drain();

    const wakes = wakesTo(collection, historyCollection, GP);
    assert.equal(wakes.length, 1, 'the PENDING beat still bubbles to the grandparent via the resolved root edge');
    assert.match(wakes[0].prompt, /paused \(pending\), not done/i, 'and is a labelled pause, not a terminal');
  });
});

// ── LIN-1357: distinct beat items sharing one edge must EACH wake ────────────
//
// The confirmed incident: a multi-beat stepper resumes ONE warm session
// repeatedly via `followUpTo`+`force`, so several DISTINCT dispatch items
// (beat 1, beat 2, …) all resolve to the SAME edge doc. The old per-edge
// BOOLEAN witness (`terminalWakeEnqueued`) treated "one edge → at most one
// terminal wake, ever" — so beat 1's terminal burned the witness and every
// later beat's terminal on that edge was silently dropped before a wake was
// even built, permanently stalling the held parent. A single-terminal test is
// a FALSE GREEN here (the witness starts empty, so it wakes on the first
// terminal even with the bug fully present) — the real regression pin is a
// SECOND terminal from a DISTINCT item on the SAME edge.
describe('addFeedback wake — LIN-1357 per-(edge, producing item) terminal witness', () => {
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  // beat1 IS the edge (no followUpTo, subscribed up to PARENT). beat2 and beat3
  // are DISTINCT dispatches resumed into the same warm session via
  // followUpTo+force, so _resolveEdgeDoc walks BOTH back to beat1 — mirroring
  // the real LIN-1316 incident topology (93efbea2 / c0282b75).
  //
  // Beats 2..N anchor on beat1, NOT on the previous beat: `autopilot-kickoff`
  // mandates `followUpTo: ROOT` as a stable anchor. Confirmed against the live
  // LIN-1355 incident dispatches — beat1 f2693c15 (followUpTo: null), beat2
  // 10373994 and beat3 76484b16 BOTH carry `followUpTo: f2693c15, force: true`
  // on session 63b94c3f. That is why one poisoned edge starved every later beat.
  async function seedStepperEdgeTopology(store, { subscription = 'everything' } = {}) {
    const PARENT = 'parent-S1';
    const beat1 = await store.addItem(URL_KEY, {
      prompt: 'stepper beat 1', kind: 'research', issueIdentifier: 'LIN-1357',
      reportsTo: PARENT, subscription
    });
    await store.takeItem(beat1._id, URL_KEY, 'token-1');

    const beat2 = await store.addItem(URL_KEY, {
      prompt: 'stepper beat 2', kind: 'research', issueIdentifier: 'LIN-1357',
      followUpTo: beat1._id, reportsTo: PARENT, subscription, force: true
    });
    await store.takeItem(beat2._id, URL_KEY, 'token-2');

    const beat3 = await store.addItem(URL_KEY, {
      prompt: 'stepper beat 3', kind: 'research', issueIdentifier: 'LIN-1357',
      followUpTo: beat1._id, reportsTo: PARENT, subscription, force: true
    });
    await store.takeItem(beat3._id, URL_KEY, 'token-3');

    return { beat1Id: beat1._id, beat2Id: beat2._id, beat3Id: beat3._id, parent: PARENT };
  }

  test('THE REGRESSION PIN — a SECOND [done] terminal from a DISTINCT beat item resolving to the same edge wakes the parent AGAIN', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { beat1Id, beat2Id, parent } = await seedStepperEdgeTopology(store);

    await store.addFeedback(beat1Id, URL_KEY, { message: '[done] beat 1 complete' }, 'token-1');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 1, "beat 1's terminal wakes the parent once");

    await store.addFeedback(beat2Id, URL_KEY, { message: '[done] beat 2 complete' }, 'token-2');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 2,
      'beat 2 — a DISTINCT item on the SAME edge — wakes the parent a SECOND time. Fails on the old per-edge boolean witness, passes on the per-item set.');
  });

  // LIN-1355 close-out, review ledger item 2: the pin above stops at N=2, but the
  // reported incident ran a 5-beat drip. "Two works" was the exact reasoning shape
  // that let the original bug ship (the old boolean also passed at N=1), so the
  // generalisation is pinned rather than argued from set semantics.
  test('N BEATS, N WAKES — a THIRD distinct beat item on the same edge still wakes the parent (the witness does not saturate past 2)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { beat1Id, beat2Id, beat3Id, parent } = await seedStepperEdgeTopology(store);

    await store.addFeedback(beat1Id, URL_KEY, { message: '[done] beat 1 complete' }, 'token-1');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 1, 'beat 1 → wake 1');

    await store.addFeedback(beat2Id, URL_KEY, { message: '[done] beat 2 complete' }, 'token-2');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 2, 'beat 2 → wake 2');

    await store.addFeedback(beat3Id, URL_KEY, { message: '[done] beat 3 complete' }, 'token-3');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 3,
      'beat 3 — a THIRD distinct item on the SAME edge — wakes the parent again. Pins the per-item witness at the arity production actually runs.');

    const edgeDoc = await store.historyCollection.findOne({ _id: beat1Id });
    assert.deepEqual(
      [...edgeDoc.terminalWakeItems].sort(),
      [beat1Id, beat2Id, beat3Id].sort(),
      'the witness set holds all THREE producing items — it accumulates, it does not cap'
    );
  });

  test('the [blocked] sibling: a SECOND [blocked] from a distinct beat item on the same edge also wakes again', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { beat1Id, beat2Id, parent } = await seedStepperEdgeTopology(store);

    await store.addFeedback(beat1Id, URL_KEY, { message: '[blocked] beat 1 needs input' }, 'token-1');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 1, "beat 1's [blocked] wakes the parent once");

    await store.addFeedback(beat2Id, URL_KEY, { message: '[blocked] beat 2 needs input' }, 'token-2');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, parent).length, 2,
      '[blocked] shares the terminal path with [done]/[failed], so a distinct beat item wakes again the same way');
  });

  test('a re-report of beat 2\'s OWN terminal does not enqueue a THIRD wake (same-item suppression holds under the new witness)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const { beat1Id, beat2Id, parent } = await seedStepperEdgeTopology(store);

    await store.addFeedback(beat1Id, URL_KEY, { message: '[done] beat 1 complete' }, 'token-1');
    await store.addFeedback(beat2Id, URL_KEY, { message: '[done] beat 2 complete' }, 'token-2');
    await store.addFeedback(beat2Id, URL_KEY, { message: '[done] beat 2 complete (re-reported)' }, 'token-2');
    await drain();

    assert.equal(wakesTo(collection, historyCollection, parent).length, 2,
      'still exactly two wakes — beat 1 + beat 2 — the re-report of beat 2 is suppressed');
  });

  test('the edge doc records BOTH producing item ids in its terminal witness set', async () => {
    const { store } = makeStore();
    const { beat1Id, beat2Id } = await seedStepperEdgeTopology(store);

    await store.addFeedback(beat1Id, URL_KEY, { message: '[done] beat 1 complete' }, 'token-1');
    await store.addFeedback(beat2Id, URL_KEY, { message: '[done] beat 2 complete' }, 'token-2');
    await drain();

    const edgeDoc = await store.historyCollection.findOne({ _id: beat1Id });
    assert.ok(Array.isArray(edgeDoc.terminalWakeItems), 'the witness is a set, not a boolean');
    assert.ok(edgeDoc.terminalWakeItems.includes(beat1Id), 'records beat 1 as a producing item');
    assert.ok(edgeDoc.terminalWakeItems.includes(beat2Id), 'records beat 2 as a producing item');
    assert.equal(edgeDoc.terminalWakeItems.length, 2, 'exactly the two distinct producing items, no duplicates');
  });
});

describe('addFeedback wake — LIN-2078 abort-row exclusion', () => {
  // Mirrors the real incident topology: a single abort produces TWO terminal
  // posts — one on the abort item itself (routes/proxy.js:5818 /
  // routes/dispatch.js:540 stamp sessionId on it unconditionally), one on the
  // aborted child's OWN row (LIN-1471, added to close a separate wake hole).
  // Both are sessioned to the same parent and both post a terminal marker for
  // the same logical event, so — pre-fix — each independently wins the
  // per-(edge, producing-item) CAS and mints its own wake, duplicating the
  // legitimate LIN-1471 child-row wake with a content-free one built from the
  // abort row's own (mostly-empty) data.
  test('an abort + its aborted child both posting terminal feedback mints exactly ONE wake, and it is the CHILD row, not the abort row', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    // The item being aborted — the LIN-1471 child row.
    const child = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(child._id, URL_KEY, 'token-child');

    // The abort item itself, sessioned to the same parent.
    const abortItem = await store.addItem(URL_KEY, {
      abort: true, abortTo: child._id, reportsTo: PARENT, subscription: 'everything', target: 'cli'
    });
    await store.takeItem(abortItem._id, URL_KEY, 'token-abort');

    // Both rows post a terminal notice for the same abort event — the LIN-2078
    // defect topology: two producing rows, each independently eligible to mint
    // a wake absent the guard.
    await store.addFeedback(abortItem._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-abort');
    await store.addFeedback(child._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-child');
    await drain();

    const wakes = wakeItems(collection, historyCollection).filter(w => w.followUpTo === PARENT);
    assert.equal(wakes.length, 1,
      'exactly one wake mints — a test only asserting "one wake exists" would pass with the WRONG wake surviving, which is precisely the bug');
    assert.equal(wakes[0].producingItemId, child._id,
      "the surviving wake's producing row (LIN-1698 durable witness field) is the child's _id, not the abort row's");
  });

  test('order-independent: the abort row posting AFTER the child row still yields exactly one (child-produced) wake', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const child = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(child._id, URL_KEY, 'token-child');

    const abortItem = await store.addItem(URL_KEY, {
      abort: true, abortTo: child._id, reportsTo: PARENT, subscription: 'everything', target: 'cli'
    });
    await store.takeItem(abortItem._id, URL_KEY, 'token-abort');

    await store.addFeedback(child._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-child');
    await store.addFeedback(abortItem._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-abort');
    await drain();

    const wakes = wakeItems(collection, historyCollection).filter(w => w.followUpTo === PARENT);
    assert.equal(wakes.length, 1, 'still exactly one wake regardless of which row posts first');
    assert.equal(wakes[0].producingItemId, child._id, "the surviving wake is still the child's");
  });

  test('the abort-rejection [failed] variant (target already gone) also produces ZERO wakes from the abort row', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    // No child row exists here — the target is already gone, which is exactly
    // why the runner rejects the abort with [failed] instead of [aborted].
    const abortItem = await store.addItem(URL_KEY, {
      abort: true, abortTo: 'some-vanished-id', reportsTo: PARENT, subscription: 'everything', target: 'cli'
    });
    await store.takeItem(abortItem._id, URL_KEY, 'token-abort');

    await store.addFeedback(abortItem._id, URL_KEY, { message: '[failed] no live session to resume' }, 'token-abort');
    await drain();

    const wakes = wakeItems(collection, historyCollection).filter(w => w.followUpTo === PARENT);
    assert.equal(wakes.length, 0, 'the gone-target abort-rejection produces no wake — this silence is intentional, not a bug (plan-review Note A)');
  });
});

// ── LIN-2297: class-aware once-only wake guard ─────────────────────────────
//
// Pre-fix, the once-only guard was keyed on bare `doc._id` for EVERY wake
// marker, including `[blocked]`. A `[blocked]` wake therefore burned the same
// guard slot a later genuine terminal (`[done]`/`[aborted]`/…) on that same
// row needed, silently dropping it. The fix keys the guard/witness on
// `(producing item, marker class)`, derived via `deriveTerminalStatus` (the
// same blocked-vs-terminal discriminator `dispatch-terminal.js` already
// owns): bare `doc._id` for a genuine terminal, `${doc._id}#blocked` for a
// blocked wake. `producingItemId` on the minted row stays the bare id — it is
// row attribution, not guard identity.
describe('addFeedback wake — LIN-2297 class-aware once-only guard', () => {
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  test('THE PIN — [blocked] then [done] on the SAME producing item mints a SECOND wake, not suppressed', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);
    const PARENT = 'parent-S1';

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1,
      "the child's [blocked] wakes the parent once — fails pre-fix if the guard suppresses even the FIRST wake");

    await store.addFeedback(child._id, URL_KEY, { message: '[done] finished after unblock' }, 'token-a');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 2,
      'a SECOND wake mints from the SAME row for the genuine [done] terminal — this is the bug this ticket fixes: pre-fix, the [blocked] wake already burned the guard slot and this [done] is dropped as already-woke-for-this-item');

    const doneWake = wakes[1];
    assert.equal(doneWake.producingItemId, child._id, 'producingItemId on the minted row stays the BARE row id — row attribution, not guard identity');
    assert.equal(doneWake.followUpTo, PARENT);
    assert.match(doneWake.prompt, /Outcome:\s*\[done\] finished after unblock/,
      "the acceptance witness: the SECOND wake's Outcome line carries the genuine [done] marker, not just \"a wake exists\"");
  });

  test('negative control — same-class re-report suppressed ([blocked] -> [blocked])', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);
    const PARENT = 'parent-S1';

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] still need a human' }, 'token-a');
    await drain();

    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1,
      'a repeated [blocked] on the same row is still suppressed — same-class suppression (LIN-1357) must survive the class-aware re-key');
  });

  test('negative control — same-class re-report suppressed ([done] -> [done]) on a row that already carries a [blocked] witness', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);
    const PARENT = 'parent-S1';

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[done] finished after unblock' }, 'token-a');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 2, 'blocked + done — two distinct classes, two wakes');

    await store.addFeedback(child._id, URL_KEY, { message: '[done] finished after unblock (re-reported)' }, 'token-a');
    await drain();

    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 2,
      'still exactly two wakes — the re-reported [done] is suppressed by the bare-key guard even though this row also carries a suffixed #blocked key, confirming the bare-key path was not accidentally widened');
  });

  test('sibling 1 — abort of a blocked child still wakes the parent (confirmed live regression)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1, "the child's [blocked] wakes the parent once");

    // LIN-2078/LIN-1471 abort topology: an abort item posts its own [aborted]
    // (excluded, LIN-2078), and the aborted child's OWN row also posts
    // [aborted] (the LIN-1471 mirror) — the sole surviving channel.
    const abortItem = await store.addItem(URL_KEY, {
      abort: true, abortTo: child._id, reportsTo: PARENT, subscription: 'everything', target: 'cli'
    });
    await store.takeItem(abortItem._id, URL_KEY, 'token-abort');

    await store.addFeedback(abortItem._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-abort');
    await store.addFeedback(child._id, URL_KEY, { message: '[aborted] cancelled by operator' }, 'token-a');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 2,
      "a SECOND wake mints from the child's own [aborted] mirror — pre-fix, the earlier [blocked] wake already burned the guard slot and the LIN-1471 abort mirror is silently dropped, so the parent is never told its blocked branch was cancelled");
    assert.equal(wakes[1].producingItemId, child._id, "the surviving abort wake's producing row is the child's, not the abort item's");
    assert.match(wakes[1].prompt, /Outcome:\s*\[aborted\] cancelled by operator/, 'the second wake carries the genuine [aborted] marker');
  });

  test('witness collision + contents — [blocked] then [done] leaves TWO distinct, correctly-populated witness entries', async () => {
    const { store } = makeStore();
    const child = await takenChild(store);

    const blockedResult = await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await drain();
    const doneResult = await store.addFeedback(child._id, URL_KEY, { message: '[done] finished after unblock' }, 'token-a');
    await drain();
    assert.ok(blockedResult && doneResult);

    const edgeDoc = await store.historyCollection.findOne({ _id: child._id });
    const witnessKeys = Object.keys(edgeDoc.wakeWitnessMeta || {}).sort();
    assert.deepEqual(witnessKeys, [child._id, `${child._id}#blocked`].sort(),
      'exactly two witness keys: the bare id (the [done] witness) and the #blocked-suffixed id (the [blocked] witness)');

    const bareWitness = edgeDoc.wakeWitnessMeta[child._id];
    const blockedWitness = edgeDoc.wakeWitnessMeta[`${child._id}#blocked`];

    // A partial re-key (every write site EXCEPT the best-effort mintedWakeId
    // stamp-back) would leave one of these `mintedWakeId`s stuck at `null`
    // while `feedbackIndex` looks populated on both — the exact false-green
    // the plan-review's applied-patch probe found. Assert CONTENTS, not just
    // key existence.
    assert.ok(typeof bareWitness.feedbackIndex === 'number', 'the bare-key witness carries a feedbackIndex');
    assert.ok(typeof blockedWitness.feedbackIndex === 'number', 'the #blocked witness carries a feedbackIndex');

    // Scan both collections directly (mirrors the wakeItems() helper above).
    const allWakes = [
      ...store.collection._docs.filter(d => d.kind === 'wake' && d.producingItemId === child._id),
      ...store.historyCollection._docs.filter(d => d.kind === 'wake' && d.producingItemId === child._id)
    ];
    const blockedWakeRow = allWakes.find(w => /\[blocked\]/.test(w.prompt));
    const doneWakeRow = allWakes.find(w => /\[done\]/.test(w.prompt));
    assert.ok(blockedWakeRow && doneWakeRow, 'both minted wake rows are findable by their producing item');

    assert.equal(blockedWitness.mintedWakeId, blockedWakeRow._id,
      "the #blocked witness's mintedWakeId equals the [blocked] wake's OWN row id, not the [done] wake's");
    assert.equal(bareWitness.mintedWakeId, doneWakeRow._id,
      "the bare witness's mintedWakeId equals the [done] wake's OWN row id, not the [blocked] wake's");
  });

  test('witness collision negative control — [blocked] -> [blocked] leaves exactly ONE witness key, no spurious bare entry', async () => {
    const { store } = makeStore();
    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] need a human' }, 'token-a');
    await drain();
    const edgeDocAfterFirst = await store.historyCollection.findOne({ _id: child._id });
    const firstMintedWakeId = edgeDocAfterFirst.wakeWitnessMeta[`${child._id}#blocked`].mintedWakeId;

    await store.addFeedback(child._id, URL_KEY, { message: '[blocked] still need a human' }, 'token-a');
    await drain();

    const edgeDoc = await store.historyCollection.findOne({ _id: child._id });
    const witnessKeys = Object.keys(edgeDoc.wakeWitnessMeta || {});
    assert.deepEqual(witnessKeys, [`${child._id}#blocked`],
      'exactly ONE witness key — the #blocked-suffixed id. A partial re-key (the stamp-back left un-rekeyed) fabricates a spurious BARE child._id entry with no seed under this exact sequence, which this asserts against explicitly.');
    assert.ok(!(child._id in (edgeDoc.wakeWitnessMeta || {})), 'no bare child._id key exists');

    assert.equal(edgeDoc.wakeWitnessMeta[`${child._id}#blocked`].mintedWakeId, firstMintedWakeId,
      "the witness's mintedWakeId is unchanged by the suppressed repeat — still the FIRST [blocked] wake's row id");
  });
});

// ── LIN-2331: within-class terminal-wake collisions, pinned against the
// PRODUCTION topology ──────────────────────────────────────────────────────
//
// LIN-2297 (above) made the once-only guard class-aware, but only within ONE
// row. A single-row probe run against LIN-2297's own fix surfaced two
// apparent within-class gaps — a `[blocked]` -> resume -> `[blocked]`
// re-block, and a `[done]` -> `[failed]` double-terminal — that each
// collapsed to one wake. LIN-2331's research (see the ticket) found BOTH
// gaps are artifacts of that single-row probe: production never re-posts a
// second wake-worthy marker onto the SAME row.
//
//  - Every writer that resumes a blocked session (dispatcher.js's
//    resumeSession/signalFollowUp) repoints itemMetadata.itemId onto a
//    FOLLOW-UP item before the session can re-block, so the re-block lands
//    on a distinct row (`R2.followUpTo = R1`), not back on R1.
//  - The read-layer's documented done->failed sequence
//    (docs/proxy-integration.md) is scoped to a LATER LINEAGE SIBLING —
//    again a distinct row — never a same-row status change.
//
// These tests pin that two-row topology directly, guarding against
// re-deriving "one wake" from a single-row reproduction a third time. They
// assert NO behavioural change: `wakeGuardKey` (lib/dispatch-store.js:1868)
// is untouched by this ticket (see LIN-2414 for the one remaining excluded
// carrier, the stall-failsafe refire over a blocked hold).
describe('addFeedback wake — LIN-2331 regression: two-row production topology', () => {
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  test('re-block across a follow-up repoint: R1 [blocked], resume onto R2 (followUpTo=R1), R2 [blocked] — TWO wakes, guard keys R1#blocked / R2#blocked', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const r1 = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r1._id, URL_KEY, 'token-r1');

    await store.addFeedback(r1._id, URL_KEY, { message: '[blocked] need a human' }, 'token-r1');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1, 'R1 [blocked] wakes the parent once');

    // Production repoint (dispatcher.js resumeSession/signalFollowUp): the
    // resumed session's feedback now lands on a NEW follow-up row, not back
    // on R1 — this is what the single-row probe missed.
    const r2 = await store.addItem(URL_KEY, {
      prompt: 'resume after unblock', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r1._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r2._id, URL_KEY, 'token-r2');

    await store.addFeedback(r2._id, URL_KEY, { message: '[blocked] blocked on something NEW' }, 'token-r2');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 2,
      'the re-block on the follow-up row mints a SECOND wake — the collision reported against a single row does not reproduce under the two-row production topology');
    assert.match(wakes[1].prompt, /Outcome:\s*\[blocked\] blocked on something NEW/,
      "the acceptance witness: the SECOND wake's Outcome line carries R2's NEW blocked reason, not a stale echo of R1's");

    const edgeDoc = await store.historyCollection.findOne({ _id: r1._id });
    assert.deepEqual(
      [...(edgeDoc.terminalWakeItems || [])].sort(),
      [`${r1._id}#blocked`, `${r2._id}#blocked`].sort(),
      'guard keys are R1#blocked and R2#blocked — distinct producing rows each win their own once-only slot'
    );
  });

  test('N=3 blocked lineage: R1 [blocked], R2 (followUpTo=R1) [blocked], R3 (followUpTo=R2) [blocked] — THREE wakes, guard keys R1#blocked / R2#blocked / R3#blocked', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const r1 = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r1._id, URL_KEY, 'token-r1');
    await store.addFeedback(r1._id, URL_KEY, { message: '[blocked] need a human' }, 'token-r1');
    await drain();

    const r2 = await store.addItem(URL_KEY, {
      prompt: 'resume after unblock', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r1._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r2._id, URL_KEY, 'token-r2');
    await store.addFeedback(r2._id, URL_KEY, { message: '[blocked] blocked on something NEW' }, 'token-r2');
    await drain();

    const r3 = await store.addItem(URL_KEY, {
      prompt: 'resume after second unblock', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r2._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r3._id, URL_KEY, 'token-r3');
    await store.addFeedback(r3._id, URL_KEY, { message: '[blocked] blocked on something ELSE AGAIN' }, 'token-r3');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 3,
      'a third re-block, on a third follow-up row, mints a THIRD wake — the once-only witness does not saturate past two blocked rows');
    assert.match(wakes[2].prompt, /Outcome:\s*\[blocked\] blocked on something ELSE AGAIN/,
      "the acceptance witness: the THIRD wake's Outcome line carries R3's NEW blocked reason, not a stale echo of R1's or R2's");

    const edgeDoc = await store.historyCollection.findOne({ _id: r1._id });
    assert.deepEqual(
      [...(edgeDoc.terminalWakeItems || [])].sort(),
      [`${r1._id}#blocked`, `${r2._id}#blocked`, `${r3._id}#blocked`].sort(),
      'guard keys are R1#blocked, R2#blocked and R3#blocked — three distinct producing rows each win their own once-only slot'
    );
  });
});

// ── LIN-2331: lineage-sibling terminal contract ─────────────────────────────
//
// The read layer (docs/proxy-integration.md, routes/proxy.js) documents that
// a row which already reached `done` can later read `failed` when a LATER
// LINEAGE SIBLING fails. That is a distinct-rows statement, and the store
// already honours it: two rows carry two guard keys and mint two wakes. This
// pins that contract directly so it cannot be mistaken for the same-row
// `[done]` -> `[failed]` case (LIN-1357's own suppression, correctly
// unchanged) that the single-row probe conflated it with.
describe('addFeedback wake — LIN-2331 regression: lineage-sibling done->failed contract', () => {
  const wakesTo = (collection, historyCollection, target) =>
    wakeItems(collection, historyCollection).filter(w => w.followUpTo === target);

  test('lineage sibling: R1 [done], R2 (followUpTo=R1) [failed] — TWO wakes, bare guard keys R1 / R2', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const r1 = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r1._id, URL_KEY, 'token-r1');

    await store.addFeedback(r1._id, URL_KEY, { message: '[done] shipped' }, 'token-r1');
    await drain();
    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1, 'R1 [done] wakes the parent once');

    const r2 = await store.addItem(URL_KEY, {
      prompt: 'follow-up after done', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r1._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r2._id, URL_KEY, 'token-r2');

    await store.addFeedback(r2._id, URL_KEY, { message: '[failed] the follow-up failed' }, 'token-r2');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 2,
      'a lineage-sibling [failed] after [done] mints a SECOND wake — distinct rows, distinct guard keys, matching the documented read-layer contract');
    assert.match(wakes[1].prompt, /Outcome:\s*\[failed\] the follow-up failed/,
      "the acceptance witness: the SECOND wake's Outcome line carries the sibling's genuine [failed] outcome");

    const edgeDoc = await store.historyCollection.findOne({ _id: r1._id });
    assert.deepEqual(
      [...(edgeDoc.terminalWakeItems || [])].sort(),
      [r1._id, r2._id].sort(),
      'guard keys are the BARE row ids R1 and R2 — a lineage-sibling status change, not a same-row re-report'
    );
  });

  test('N=3 bare lineage: R1 [done], R2 (followUpTo=R1) [failed], R3 (followUpTo=R2) [done] — THREE wakes, bare guard keys R1 / R2 / R3', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';

    const r1 = await store.addItem(URL_KEY, {
      prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-42',
      reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r1._id, URL_KEY, 'token-r1');
    await store.addFeedback(r1._id, URL_KEY, { message: '[done] shipped' }, 'token-r1');
    await drain();

    const r2 = await store.addItem(URL_KEY, {
      prompt: 'follow-up after done', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r1._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r2._id, URL_KEY, 'token-r2');
    await store.addFeedback(r2._id, URL_KEY, { message: '[failed] the follow-up failed' }, 'token-r2');
    await drain();

    const r3 = await store.addItem(URL_KEY, {
      prompt: 'follow-up after failed', kind: 'implementation', issueIdentifier: 'LIN-42',
      followUpTo: r2._id, reportsTo: PARENT, subscription: 'everything'
    });
    await store.takeItem(r3._id, URL_KEY, 'token-r3');
    await store.addFeedback(r3._id, URL_KEY, { message: '[done] the retry shipped' }, 'token-r3');
    await drain();

    const wakes = wakesTo(collection, historyCollection, PARENT);
    assert.equal(wakes.length, 3,
      'a third lineage sibling on a third row mints a THIRD wake — the once-only witness does not saturate past two bare-keyed rows');
    assert.match(wakes[2].prompt, /Outcome:\s*\[done\] the retry shipped/,
      "the acceptance witness: the THIRD wake's Outcome line carries R3's genuine [done] outcome, not a stale echo of R1's or R2's");

    const edgeDoc = await store.historyCollection.findOne({ _id: r1._id });
    assert.deepEqual(
      [...(edgeDoc.terminalWakeItems || [])].sort(),
      [r1._id, r2._id, r3._id].sort(),
      'guard keys are the BARE row ids R1, R2 and R3 — three distinct lineage-sibling status changes, not same-row re-reports'
    );
  });

  test('negative control (unchanged): a genuine same-row re-report stays suppressed — [done] -> [done] on ONE row mints only one wake', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';
    const child = await takenChild(store, { reportsTo: PARENT });

    await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped (re-reported)' }, 'token-a');
    await drain();

    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 1,
      "LIN-1357's original purpose survives: a genuine re-report of the SAME row's terminal is still suppressed, not re-derived into a second wake");
  });

  test('negative control (unchanged): [pending] -> [pending] on one row stays deliberately unguarded — mints two wakes', async () => {
    const { store, collection, historyCollection } = makeStore();
    const PARENT = 'parent-S1';
    const child = await takenChild(store, { reportsTo: PARENT });

    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 1 done' }, 'token-a');
    await store.addFeedback(child._id, URL_KEY, { message: '[pending] beat 2 done' }, 'token-a');
    await drain();

    assert.equal(wakesTo(collection, historyCollection, PARENT).length, 2,
      'PENDING-external stays deliberately unguarded (LIN-843) — this must not be swept up by any re-keying of the terminal/blocked guard');

    const edgeDoc = await store.historyCollection.findOne({ _id: child._id });
    assert.equal((edgeDoc.terminalWakeItems || []).includes(child._id), false,
      '[pending] never touches the terminal witness set at all');
  });
});

// ── LIN-2121: wake rows carry issueIdentifier, reachable by issue-scoped reads ──
//
// Wake follow-up rows are minted by `buildWakeFollowUp` (addressed to a parent
// session, `kind:'wake'`) and were historically identifier-less, so the
// `?issueIdentifier=` scoped listing (`listItems`/`listHistory`, the
// proxy-dispatch read path) could not reach them — they surfaced only in the
// shallow, truncated unscoped view. The fix stamps the triggering dispatch's
// own `issueIdentifier` onto the wake descriptor at construction time, so the
// minted row is scoped-reachable from the moment it is enqueued.
describe('buildWakeFollowUp / addFeedback — LIN-2121 issue-scoped wake rows', () => {
  test('the descriptor inherits issueIdentifier from the triggering child dispatch', () => {
    const wake = buildWakeFollowUp(makeChild({ issueIdentifier: 'LIN-2121' }), doneFeedback);
    assert.ok(wake, 'expected a descriptor');
    assert.equal(wake.issueIdentifier, 'LIN-2121', 'the scoping field rides the descriptor');
  });

  test('an identifier-less trigger stamps null — never a fabricated id, never a crash', () => {
    const wake = buildWakeFollowUp(makeChild({ issueIdentifier: undefined }), doneFeedback);
    assert.ok(wake, 'a terminal on an identifier-less edge still wakes');
    assert.equal(wake.issueIdentifier, null, 'absent trigger identifier stamps an explicit null');
  });

  test('the enqueued wake is returned by BOTH issue-scoped reads (listItems live, listHistory archived)', async () => {
    const { store, collection, historyCollection } = makeStore();
    const child = await takenChild(store);

    await store.addFeedback(child._id, URL_KEY, { message: '[done] shipped' }, 'token-a');
    await drain();

    const [wake] = wakeItems(collection, historyCollection);
    assert.ok(wake, 'a wake was enqueued');
    assert.equal(wake.issueIdentifier, 'LIN-42',
      'THE PIN: the minted wake row carries the scoping field — pre-fix this is null and the two reads below miss it');

    // While queued: the scoped listing (indexed on {urlKey, issueIdentifier}) reaches it.
    const live = await store.listItems(URL_KEY, { issueIdentifier: 'LIN-42' });
    assert.ok(live.some(i => i.id === wake._id),
      'issue-scoped listItems returns the wake row');

    // Once claimed and archived: scoped history reaches it too.
    await store.takeItem(wake._id, URL_KEY, 'token-b');
    const hist = await store.listHistory(URL_KEY, { issueIdentifier: 'LIN-42' });
    assert.ok(hist.items.some(i => i.id === wake._id),
      'issue-scoped listHistory returns the archived wake row');

    // And the scope is a real filter, not a pass-through: a different issue misses it.
    const other = await store.listHistory(URL_KEY, { issueIdentifier: 'LIN-9999' });
    assert.ok(!other.items.some(i => i.id === wake._id),
      'the wake does not leak into an unrelated issue-scoped read');
  });
});

// ── LIN-3257 (M1 shadow): the pure classifier ─────────────────────────────────
// classifyWake is read-only data for the shadow tally. It never suppresses a
// wake; these cases pin each classification class the ticket names.

describe('classifyWake — LIN-3257 shadow classes', () => {
  test('terminal markers are never candidates: false/terminal', () => {
    for (const marker of ['done', 'complete', 'failed', 'aborted']) {
      assert.deepEqual(classifyWake({ marker, message: '[x] finished' }), { wouldSkip: false, reason: 'terminal' });
    }
  });

  test('[blocked] is never a candidate: false/blocked', () => {
    assert.deepEqual(classifyWake({ marker: 'blocked', message: '[blocked] waiting on a human' }), { wouldSkip: false, reason: 'blocked' });
  });

  test('a terminal is classified terminal even when person-originated (class order)', () => {
    assert.deepEqual(
      classifyWake({ marker: 'done', personOriginated: true, message: '[done] x' }),
      { wouldSkip: false, reason: 'terminal' }
    );
  });

  test('a person-originated pause is never a candidate: false/person', () => {
    assert.deepEqual(
      classifyWake({
        marker: 'pending',
        personOriginated: true,
        message: '[pending] waiting on LIN-1',
        prior: { marker: 'pending', refs: ['LIN-1'], text: '[pending] waiting on lin-#' }
      }),
      { wouldSkip: false, reason: 'person' }
    );
  });

  test('the first pause from a child is never a candidate: false/first-pause', () => {
    assert.deepEqual(
      classifyWake({ marker: 'pending', message: '[pending] waiting on LIN-1', prior: null }),
      { wouldSkip: false, reason: 'first-pause' }
    );
    // A terminal wake in between resets the repeat state: the next pause is first.
    assert.deepEqual(
      classifyWake({
        marker: 'pending',
        message: '[pending] waiting on LIN-1',
        prior: { marker: 'done', refs: ['LIN-1'], text: '[done] shipped' }
      }),
      { wouldSkip: false, reason: 'first-pause' }
    );
  });

  test('a changed awaited target is never a candidate: false/target-changed', () => {
    const prior = { marker: 'pending', refs: ['LIN-3257'], text: '[pending] waiting on lin-#' };
    // Different ref, same prose.
    assert.deepEqual(
      classifyWake({ marker: 'pending', message: '[pending] waiting on LIN-3258', prior }),
      { wouldSkip: false, reason: 'target-changed' }
    );
    // A new grandchild id is a different ref too.
    assert.deepEqual(
      classifyWake({
        marker: 'pending',
        message: '[pending] waiting on child 11111111-1111-1111-1111-111111111111',
        prior
      }),
      { wouldSkip: false, reason: 'target-changed' }
    );
  });

  test('an empty/unparseable message never marks: false/target-changed', () => {
    const prior = { marker: 'pending', refs: [], text: '' };
    assert.deepEqual(classifyWake({ marker: 'pending', message: '', prior }), { wouldSkip: false, reason: 'target-changed' });
    assert.deepEqual(classifyWake({ marker: 'pending', message: '   ', prior }), { wouldSkip: false, reason: 'target-changed' });
  });

  test('a repeat pause with the same refs is a candidate: true/repeat-same-target', () => {
    const message = '[pending] still waiting on LIN-3257 (step 2)';
    const prior = { marker: 'pending', refs: ['LIN-3257'], text: '[pending] still waiting on lin-# (step #)' };
    assert.deepEqual(classifyWake({ marker: 'pending', message, prior }), { wouldSkip: true, reason: 'repeat-same-target' });
  });

  test('a repeat pause with no refs and digits aside is a candidate: true/repeat-same-message', () => {
    const prior = { marker: 'pending', refs: [], text: '[pending] not done - waiting # min' };
    assert.deepEqual(
      classifyWake({ marker: 'pending', message: '[pending] Not done - waiting 15 min', prior }),
      { wouldSkip: true, reason: 'repeat-same-message' }
    );
  });

  test('digits do not merge distinct refs: LIN-3257 vs LIN-3258 are target-changed', () => {
    const prior = { marker: 'pending', refs: ['LIN-3257'], text: 'waiting on lin-#' };
    assert.equal(classifyWake({ marker: 'pending', message: 'waiting on LIN-3258', prior }).wouldSkip, false);
    assert.equal(classifyWake({ marker: 'pending', message: 'waiting on LIN-3258', prior }).reason, 'target-changed');
  });

  test('wakeFingerprint extracts LIN refs, UUIDs and #PRs, and normalizes digits', () => {
    const fp = wakeFingerprint('waiting on LIN-3257, dispatch 11111111-2222-3333-4444-555555555555 and #42 after 15 min');
    assert.deepEqual(fp.refs, ['#42', '11111111-2222-3333-4444-555555555555', 'LIN-3257'].sort());
    assert.equal(fp.text, 'waiting on lin-#, dispatch #-#-#-#-# and ## after # min');
  });
});

