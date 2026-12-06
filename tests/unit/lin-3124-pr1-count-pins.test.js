// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3124 PR1 (G) — baseline count pins (T5).
 *
 * The D6 §4 baselines, each an exact-equality count over the production source
 * roots (`lib`, `routes`, `server.js`), each with a +1 and a −1 planted
 * offender that must move the count. A count that regresses means a new site in
 * one of the credential surfaces the plan pins.
 *
 * The retired no-read-switch guard's arm (b) pinned the raw-session readers
 * statically; that pin lives here (5 off-session readers).
 *
 * Run with: node --test tests/unit/lin-3124-pr1-count-pins.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadStrippedSources } from '../fixtures/connection-access-guards.js';

const REAL = loadStrippedSources();

function total(sources, re) {
  let n = 0;
  for (const src of sources.values()) n += (src.match(re) || []).length;
  return n;
}

function withLine(sources, rel, line) {
  const m = new Map(sources);
  m.set(rel, `${m.get(rel)}\n${line}\n`);
  return m;
}

/** Remove the first line matching `re` (optionally only from files passing `fileRe`). */
function withoutFirstMatch(sources, re, fileRe = null) {
  const m = new Map(sources);
  for (const [rel, src] of m) {
    if (fileRe && !fileRe.test(rel)) continue;
    const lines = src.split('\n');
    const idx = lines.findIndex(l => re.test(l));
    if (idx !== -1) {
      lines.splice(idx, 1);
      m.set(rel, lines.join('\n'));
      return m;
    }
  }
  throw new Error('plant: pattern not found to remove');
}

// ---------------------------------------------------------------------------
// Count functions
// ---------------------------------------------------------------------------

function countOffSessionReaders(sources) {
  const m = new Map(sources);
  m.delete('lib/workspace-token-resolver.js');
  return total(m, /(selectOwnerWorkspaceToken|selectOwnerWorkspaceRow|selectExpiredOwnerRow|selectOwnerSessionRow|selectAllOwnerSessionRows)\(/g);
}

function countBindingWriters(sources) {
  let link = 0;
  let upsert = 0;
  for (const src of sources.values()) {
    for (const line of src.split('\n')) {
      if (!/function\s+linkProvider/.test(line) && /(^|[^a-zA-Z])linkProvider\(/.test(line)) link++;
      if (!/function\s+upsertWorkspace/.test(line) && /(^|[^a-zA-Z])upsertWorkspace\(/.test(line)) upsert++;
    }
  }
  return { link, upsert, total: link + upsert };
}

/**
 * LIN-3125 Phase 3 (F8): account↔workspace edge writers — every
 * `bindAccountToWorkspace(` CALL (never the method definition in
 * lib/account-workspace-store.js). 3 -> 4: the held `mode=new` picker arm writes
 * the new workspace's owner edge DIRECTLY (no `establishAccount`, so no
 * identityAuthenticatedAt freshness stamp). The reason is stated here and at the
 * call site in routes/held-connection.js. 4 -> 5 (LIN-4678): the Jira Basic
 * API-token link no longer calls `establishAccount` (it must never link a sign-in
 * identity), so it writes its edge to the session's own account DIRECTLY, after
 * every refusal and the Connection write; reason at the call site in
 * routes/jira-auth.js.
 */
function countWorkspaceEdgeWriters(sources) {
  let n = 0;
  for (const src of sources.values()) {
    for (const line of src.split('\n')) {
      // LIN-4700: the merge writes its edges through `copyEdgesToAccount` (it carries the removal mark, which
      // `bindAccountToWorkspace` would clear), so that call counts as the edge writer it replaced.
      if (!/(function|async)\s+(bindAccountToWorkspace|copyEdgesToAccount)/.test(line) && /(^|[^a-zA-Z])(bindAccountToWorkspace|copyEdgesToAccount)\(/.test(line)) n++;
    }
  }
  return n;
}

/**
 * LIN-3125 Phase 3 (F1): the EXPLICIT held-entry marker emitters — every
 * `withHeldMarker(` CALL (never the definition in lib/held-connection-entry.js).
 * Byte-stable at exactly 2: Add a workspace (lib/components/add-workspace.js,
 * which replaced the switcher add row and Settings "as a new workspace" in
 * LIN-4705) and the server.js GitHub add-source redirect (LIN-4696 removed
 * the second, board-provider redirect). A third call site means an entry the plan did not approve is
 * being captured (or a bare emitter was marked) — the exact F1 class the marker
 * exists to bound.
 */
function countHeldMarkerEmitters(sources) {
  let n = 0;
  for (const src of sources.values()) {
    for (const line of src.split('\n')) {
      if (!/function\s+withHeldMarker/.test(line) && /(^|[^.\w])withHeldMarker\(/.test(line)) n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// The pins: value + (check, plus, minus)
// ---------------------------------------------------------------------------

const PINS = [
  {
    id: 'off-session-readers',
    label: 'off-session raw-session credential readers',
    // LIN-3124 PR3 checkpoint C: 5 -> 6 — the connection-first arm's
    // owner-scoped provider selection (ownerHeadlessProvider) reads the owner's
    // session row, exactly as D12 specifies. Deliberate growth, not a
    // hand-rolled session scan.
    expected: 7,
    sources: REAL,
    count: countOffSessionReaders,
    plus: (s) => countOffSessionReaders(withLine(s, 'lib/workspace.js', 'const r = selectOwnerSessionRow(s, u, o);')),
    minus: (s) => countOffSessionReaders(withoutFirstMatch(s, /select(OwnerSessionRow|OwnerWorkspaceRow|ExpiredOwnerRow|OwnerWorkspaceToken|AllOwnerSessionRows)\(/, /^(?!lib\/workspace-token-resolver\.js).*/)),
  },
  {
    id: 'binding-writers',
    label: 'binding writers (linkProvider 14 + upsertWorkspace 8)',
    // LIN-3125 Phase 3 (F3): upsertWorkspace 6 -> 7. The held `mode=new` picker
    // arm (`routes/held-connection.js`) builds a fresh container and upserts it
    // before persisting the held binding — the plan's deliberate +1. linkProvider
    // is unchanged at 12 (held mode never calls it; the converter rewrites the
    // binding directly). Reason stated at the call site too.
    // LIN-4701 (D1 of plan-38a81de8): linkProvider 12 -> 13 and upsertWorkspace
    // 7 -> 8, both in lib/account-workspace-restore.js: the restore builds a local
    // entry through linkProvider (the same shape the local create route builds)
    // and adds each restored entry through upsertWorkspace, so the cap rule and
    // the lost-list clear apply to it as to every other add. A restored
    // connection-backed entry carries no credential, so it writes none.
    // LIN-4704: linkProvider 13 -> 14, `linkedCopyForMergeOffer` (lib/workspace.js). A conflict on an arm that binds
    // onto an existing container offers a detached copy of it with the arriving binding linked, so the live session
    // object is untouched until `POST /auth/merge/confirm` upserts the copy (one of the existing 8 upserts).
    expected: { link: 14, upsert: 8, total: 22 },
    sources: REAL,
    count: countBindingWriters,
    plus: (s) => countBindingWriters(withLine(withLine(s, 'lib/workspace.js', "linkProvider(ws, 'x', 'y', {});"), 'lib/workspace.js', 'upsertWorkspace(sess, w);')),
    minus: (s) => countBindingWriters(withoutFirstMatch(s, /(^|[^a-zA-Z])linkProvider\(/, /^(?!lib\/workspace\.js).*/)),
  },
  {
    // LIN-3125 Phase 3 (F8): the account↔workspace edge writers. 3 -> 4 (the
    // held new-workspace owner edge). Deliberate new pin; reason in
    // `countWorkspaceEdgeWriters` and at the call site. 4 -> 5 (LIN-4678): the
    // Jira Basic link's direct edge, replacing its `establishAccount`. Still 5
    // (LIN-4700): the merge's write moved from `bindAccountToWorkspace` to
    // `copyEdgesToAccount`, which the counter counts too. 6 (LIN-4758): the
    // restore's reconcile binds a session workspace that has no edge at all
    // (lib/account-workspace-restore.js), so its viewer is its first binder.
    id: 'workspace-edge-writers',
    label: 'account<->workspace edge writers (bindAccountToWorkspace, copyEdgesToAccount)',
    expected: 6,
    sources: REAL,
    count: countWorkspaceEdgeWriters,
    plus: (s) => countWorkspaceEdgeWriters(withLine(s, 'lib/workspace.js', "await accountWorkspaceStore.bindAccountToWorkspace('a', 'w');")),
    minus: (s) => countWorkspaceEdgeWriters(withoutFirstMatch(s, /(^|[^a-zA-Z])bindAccountToWorkspace\(/, /^(?!lib\/account-workspace-store\.js).*/)),
  },
  {
    // LIN-3125 Phase 3 (F1): the EXPLICIT held-entry marker emitters. Exactly 4 —
    // the workspace switcher's add row, render-settings "as a new workspace", and the two
    // server.js add-source redirects. Deliberate new pin (the plan's
    // `held-marker-emitters`); the reason is stated here and in §D-F1.
    // LIN-4562 made the frame's workspace menu (lib/components/frame.js) a fifth; LIN-4568 deleted the old bar's
    // menu (lib/components/navbar.js), so the rail's is the switcher's add row and the count is back to 4.
    // LIN-4696 removed the board provider's server.js add-source redirect: 3.
    // LIN-4705 replaced the rail's add rows and render-settings' "as a new workspace" verb with the one Add a workspace
    // section (lib/components/add-workspace.js): 2.
    id: 'held-marker-emitters',
    label: 'explicit held-entry marker emitters (LIN-3125 F1)',
    expected: 2,
    sources: REAL,
    count: countHeldMarkerEmitters,
    plus: (s) => countHeldMarkerEmitters(withLine(s, 'lib/workspace.js', "const u = withHeldMarker('/auth/github', p);")),
    minus: (s) => countHeldMarkerEmitters(withoutFirstMatch(s, /(^|[^.\w])withHeldMarker\(/, /^(?!lib\/held-connection-entry\.js).*/)),
  },
];

describe('LIN-3124 PR1 T5 — baseline count pins', () => {
  for (const pin of PINS) {
    test(`pin ${pin.id}: ${pin.label} is exactly ${JSON.stringify(pin.expected)}`, () => {
      assert.deepEqual(pin.count(pin.sources), pin.expected);
    });

    test(`pin ${pin.id}: planted +1 fails`, () => {
      assert.notDeepEqual(pin.plus(pin.sources), pin.expected);
    });

    test(`pin ${pin.id}: planted −1 fails`, () => {
      assert.notDeepEqual(pin.minus(pin.sources), pin.expected);
    });
  }

  test('meta: every pin has both a +1 and a −1 plant that move the count', () => {
    for (const pin of PINS) {
      assert.notDeepEqual(pin.plus(pin.sources), pin.expected, `${pin.id} +1 plant did not move the count`);
      assert.notDeepEqual(pin.minus(pin.sources), pin.expected, `${pin.id} −1 plant did not move the count`);
    }
  });
});
