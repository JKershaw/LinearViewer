// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4531: the asking kinds whose fresh row starts no run, shared by tests/unit/lin-4531-asking-kinds.test.js (the run
 * rule) and the workshop's design check (tests/unit/workshop/lin-4531-asking-kinds-design.test.js), which LIN-4763 split
 * from it. The design is the integration design in the Survey notebook, which stays in the workshop.
 */
/**
 * Kinds whose FRESH row starts no run, with the design §11 line that says why. A follow-up of any of them still inherits its
 * parent's run (below). Nothing else may be listed here without a §11 line.
 */
export const NO_RUN_JUSTIFIED = Object.freeze({
  custom: 'design §11 item 11',
});
