// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The ways a file spells out Autopilot's ranks (LIN-4382), shared by tests/unit/lin-4382-precedence-written-once.test.js
 * and the workshop's survey-notes check (tests/unit/workshop/lin-4382-survey-notes-pointer.test.js), which LIN-4763 split
 * from it.
 */
/**
 * Ways a file spells out the ranks, old and new. Whitespace is collapsed before matching, so
 * a rewrap does not hide one. Pointers ("walk the stack under the precedence policy") and the
 * ~40 unrelated uses of the word "precedence" in lib/ match none of these.
 */
export const RANK_PATTERNS = [
  // The old two- and three-level lists: "(1) an explicit goal from the human, else (2) ...".
  /\(1\)\**\s*an? (explicit )?goal from the human,? else/i,
  /overdue periodical/i,
  /past its cadence threshold/i,
  /supersedes the Orient/i,
  // The new order's own distinctive clauses.
  /no stack work can move now/i,
  /a Periodical lane reading `due`, the weekly floor/i
];

export const squash = (text) => text.replace(/\s+/g, ' ');
