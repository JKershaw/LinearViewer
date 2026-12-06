// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The reasons a closer stamps on a row (`bookkeeping.reason`), once. `LINEAGE_CLOSE_REASONS` (lib/lineage-closure.js)
 * is this list, and `closedProjection` (lib/dispatch-terminal.js) reads it for the wire's `closedReason` enum (this
 * list plus `operator`). A new reason is one edit here. LIN-4670 added `superseded` (a fresh root run took the ticket
 * over) and `blocker-cleared` (LIN-4671's).
 *
 * Its own module, not an export of lib/dispatch-terminal.js: that module's exports are the marker parsers, and
 * tests/unit/lin-4620-marker-import-census.test.js holds every importer of one to its allowlist.
 */
export const CLOSE_REASONS = Object.freeze(['handed-on', 'lineage-terminal', 'ticket-closed', 'superseded', 'blocker-cleared']);
