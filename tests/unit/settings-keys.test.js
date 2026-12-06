// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3846: the one key list, from both token stores, and Agent access rendering it.
 *
 * Run with: node --test tests/unit/settings-keys.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildKeyList, isLiveKey } from '../../lib/settings-keys.js';
import { agentAccessBody, takingWorkBody } from '../../lib/render-settings-workspace.js';
import { takingWorkOf, canTakeWork } from '../../lib/taking-work.js';

const iso = (ms) => new Date(ms).toISOString();
// A pinned clock, and every call passes it: a key expires 1 day after NOW, and `buildKeyList` / `agentAccessBody`
// default `now` to the wall clock. NOW is pinned in the past on purpose, so a call that misses `now: NOW` fails at
// once instead of on the day the fixtures' expiry passes (LIN-3949).
const NOW = Date.parse('2026-10-24T12:00:00Z');
const proxy = (over) => ({ tokenId: 'p', label: '', scope: 'read', kind: 'standard', consumed: false, hasOwner: true, grants: [], createdAt: iso(NOW - 1e3), lastUsedAt: null, expiresAt: iso(NOW + 864e5), ...over });
const queue = (over) => ({ tokenId: 'd', label: 'legacy', hasOwner: true, createdAt: iso(NOW - 1e3), lastUsedAt: null, expiresAt: iso(NOW + 864e5), ...over });

describe('kinds describe what a key can do, never where it came from', () => {
  const rows = buildKeyList({
    proxyRows: [
      proxy({ tokenId: 'r', scope: 'readWrite', grants: ['take', 'dispatch'] }),
      proxy({ tokenId: 'a', scope: 'readWrite', grants: ['dispatch'], label: 'agent-prompt-dispatch', parentTokenId: 'a-copy' }),
      proxy({ tokenId: 'd2', scope: 'readWrite', grants: ['dispatch'], label: 'prompt-driver', kind: 'bootstrap' }),
      proxy({ tokenId: 'rw', scope: 'readWrite' }),
      proxy({ tokenId: 'ro', scope: 'read' })
    ],
    dispatchRows: [queue({ tokenId: 'q' })], isOwner: true, urlKey: 'acme', now: NOW
  });
  const kind = (id) => rows.find(r => r.id === id).kind;

  // LIN-4698: the two keys that take work are named by the way they belong to, never "legacy".
  test('Claude Code runner key, can start runs, read and update, read, Simple Dispatcher key', () => {
    assert.deepEqual(['r', 'a', 'd2', 'rw', 'ro', 'q'].map(kind), ['Claude Code runner key', 'Read, update and start runs', 'Read, update and start runs', 'Read and update', 'Read', 'Simple Dispatcher key']);
    assert.ok(!rows.some(r => /legacy|queue token/i.test(`${r.kind} ${r.can} ${r.revoke.ownerOnlyNote}`)));
  });

  test('each row says which way of taking work it belongs to, if any (LIN-4698)', () => {
    const way = (id) => rows.find(r => r.id === id).way;
    assert.deepEqual(['r', 'a', 'd2', 'rw', 'ro', 'q'].map(way), ['runner', null, null, null, null, 'dispatcher']);
  });

  test('an agent prompt and a driver copy can do the same: the kind says what, the name says which (LIN-4699)', () => {
    assert.equal(kind('a'), kind('d2'));
    assert.ok(!rows.some(r => /agent prompt|driver|launch/i.test(r.kind)), 'the kind never says where a key came from');
    // Who made it and which copy it is come from the stored row: its group and its plain name.
    const row = (id) => rows.find(r => r.id === id);
    assert.deepEqual([row('a').madeBy, row('d2').madeBy], ['copy', 'copy']);
    assert.deepEqual([row('a').name, row('d2').name], ['Connect an agent prompt', 'Autopilot, Flight Companion or Passage Planner prompt']);
  });
});

describe('revoke uses today\'s DELETE routes and their owner rules', () => {
  const proxyRows = [proxy({ tokenId: 'plain' }), proxy({ tokenId: 'grants', grants: ['dispatch'] })];
  const dispatchRows = [queue({ tokenId: 'q' })];

  test('a member may revoke an ordinary key only; grant-bearing keys and every queue token are owner-only', () => {
    const rows = buildKeyList({ proxyRows, dispatchRows, isOwner: false, urlKey: 'acme', now: NOW });
    const allowed = Object.fromEntries(rows.map(r => [r.id, r.revoke.allowed]));
    assert.deepEqual(allowed, { plain: true, grants: false, q: false });
    assert.match(rows.find(r => r.id === 'q').revoke.ownerOnlyNote, /owner/);
  });

  test('the owner may revoke all of them', () => {
    assert.ok(buildKeyList({ proxyRows, dispatchRows, isOwner: true, urlKey: 'acme', now: NOW }).every(r => r.revoke.allowed));
  });

  test('the routes are the existing ones, per store', () => {
    const rows = buildKeyList({ proxyRows, dispatchRows, isOwner: true, urlKey: 'acme', now: NOW });
    assert.equal(rows.find(r => r.id === 'plain').revoke.route, '/workspace/acme/api/proxy/tokens/plain');
    assert.equal(rows.find(r => r.id === 'q').revoke.route, '/workspace/acme/api/dispatch/tokens/q');
  });

  test('a member sees "owner only" in place of the button, an owner the button', () => {
    // LIN-4698: the Simple Dispatcher key is listed, with its Revoke, under Taking work; the agent keys under Agent access.
    const pages = (isOwner) => {
      const keys = buildKeyList({ proxyRows, dispatchRows, isOwner, urlKey: 'acme', now: NOW });
      return agentAccessBody({ urlKey: 'acme', keys, now: NOW }) + takingWorkBody({ urlKey: 'acme', keys, isOwner, now: NOW });
    };
    const member = pages(false);
    const owner = pages(true);
    assert.equal((member.match(/settings-key-owner-only/g) || []).length, 2);
    assert.equal((member.match(/data-settings-ask-route/g) || []).length, 1);
    assert.equal((owner.match(/data-settings-ask-route/g) || []).length, 3);
    assert.doesNotMatch(owner, /settings-key-owner-only/);
  });
});

describe('the list shows what a person needs', () => {
  test('expiry and last use are relative (LIN-3890), and "no owner · re-issue" for an ownerless key', () => {
    // The clock is injected (LIN-3890): the renderer formats against `now`, not a second read of Date.now().
    const keys = buildKeyList({ proxyRows: [proxy({ tokenId: 'x', hasOwner: false, expiresAt: iso(NOW + 2 * 864e5), lastUsedAt: iso(NOW - 6e4) })], dispatchRows: [], isOwner: true, urlKey: 'acme', now: NOW });
    const html = agentAccessBody({ urlKey: 'acme', keys, now: NOW });
    assert.match(html, /expires in 2d/);
    assert.match(html, /last used 1m ago/);
    assert.match(html, /no owner · re-issue/);
  });

  test('New key is read, or read and update; 90 days; shown once; the one place to make a key by hand (LIN-4699)', () => {
    const html = agentAccessBody({ urlKey: 'acme', keys: [], now: NOW });
    assert.match(html, /name="scope" value="read" checked/);
    assert.match(html, /name="scope" value="readWrite"/);
    assert.match(html, /90 days and is shown once/);
    assert.match(html, /the one place to make a key by hand/);
    assert.match(html, /A key that can start runs is only made by the workspace owner copying a prompt/);
    // The New key form's inputs keep their accessible names (a wrapping label each).
    assert.match(html, /<label class="settings-ask-label">Name <input type="text" name="label"/);
    assert.match(html, /data-newkey-route="\/workspace\/acme\/api\/proxy\/tokens"/);
    assert.match(html, /settings-keys-empty/);
  });

  test('links to the event log and the agent prompt', () => {
    const html = agentAccessBody({ urlKey: 'acme', keys: [], now: NOW });
    assert.match(html, /settings-link-events/);
    assert.match(html, /settings-link-agent-prompt/);
  });
});

describe('Settings and run controls read the same liveness predicate', () => {
  // LIN-4698 replaced the merged "last poll" (latestRunnerPoll) with one fact per way (lib/taking-work.js,
  // tests/unit/taking-work.test.js). Run controls keep the either-one rule; each way's state reads the same isLiveKey.
  test('a workspace with only a live Simple Dispatcher key can take work, and only the dispatcher is set up', () => {
    const q = [queue({ lastUsedAt: iso(NOW - 6e4) })];
    const tw = takingWorkOf({ proxyRows: [], dispatchRows: q, now: NOW });
    assert.equal(canTakeWork(tw), true);
    assert.equal(tw.dispatcher.state, 'seen');
    assert.equal(tw.dispatcher.lastUsedAt, iso(NOW - 6e4));
    assert.equal(tw.runner.state, 'none');
  });

  test('an expired key is ignored by both, and the one liveness predicate holds', () => {
    const proxyRows = [proxy({ tokenId: 'old', grants: ['take'], lastUsedAt: iso(NOW - 1e3), expiresAt: iso(NOW - 5) })];
    assert.equal(takingWorkOf({ proxyRows, dispatchRows: [], now: NOW }).runner.state, 'none');
    // The one liveness predicate (LIN-3890) replaces the old isExpired: a past expiry is not live, a null one is.
    assert.equal(isLiveKey({ expiresAt: iso(NOW - 1) }, NOW), false);
    assert.equal(isLiveKey({ expiresAt: null }, NOW), true);
  });
});
