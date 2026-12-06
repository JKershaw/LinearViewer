// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one notion of "recently active" (LIN-4617, LIN-4621): 15 minutes, since Simple Dispatcher posts at least every
 * 10 (`HEARTBEAT_POST_CAP_MS`). It applies to unfinished steps only; the rule that applies it, `isRecentlyActive` and
 * `lastActivityAt`, is in lib/step-state.js, which re-exports this constant as the vocabulary's home.
 *
 * A leaf on purpose: no imports, nothing but the number. The modules whose import graph is pinned small
 * (lib/liveness-detectors.js, lib/observer-sweep.js) read the clock from here, so taking it adds no module that could
 * read a store or act (lib/step-state.js reaches 41 modules through lib/task-state.js).
 *
 * It replaced the Live console's 1h lane clock and the liveness detectors' own 15-minute constant (LIN-4621).
 */
export const RECENT_ACTIVITY_MS = 15 * 60 * 1000;
