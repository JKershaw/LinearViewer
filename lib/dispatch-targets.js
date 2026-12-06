// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one list of dispatch targets (LIN-3467). Which targets exist, and which
 * each entrance accepts, is decided here and nowhere else. Its one import is the
 * harness table (lib/dispatch-harnesses.js), which itself imports nothing, so it
 * cannot create a cycle.
 *
 * Entrance -> subset:
 *   POST /api/dispatch (target validation)        DISPATCH_TARGETS
 *   proxy dispatch / kickoff / recommend + abort  POLLED_TARGETS
 *   follow-up, Collective, runner owner gate,
 *   runner poll / take (LIN-3622),
 *   session stitching                             SESSION_TARGETS
 *   "can this session be replied to" gates        NON_SESSION_TARGETS (complement)
 *   what target a follow-up goes to               followUpTarget (LIN-3672)
 *
 * Array order is behaviour: `target must be one of: ...` messages join it.
 */

import { harnessRow } from './dispatch-harnesses.js';

/** Every target a dispatch row can carry. */
export const DISPATCH_TARGETS = Object.freeze(['cli', 'web', 'dash', 'local']);

/**
 * Poll-eligible targets (a consumer polls these). 'local' (Harbour OS) spawns server-side on the
 * server's own /dev/tty and is never polled, so remote proxy consumers cannot
 * set it and an abort cannot ride it.
 */
export const POLLED_TARGETS = Object.freeze(['cli', 'web', 'dash']);

/** Full Claude Code sessions: follow-up, Collective, owner gate, stitching. */
export const SESSION_TARGETS = Object.freeze(['cli', 'web']);

/**
 * Complement of SESSION_TARGETS. Gates that must stay open for null/unknown
 * targets test membership here instead of negating isSessionTarget.
 */
export const NON_SESSION_TARGETS = Object.freeze(
  DISPATCH_TARGETS.filter((t) => !SESSION_TARGETS.includes(t))
);

export const isSessionTarget = (target) => SESSION_TARGETS.includes(target);

/**
 * The one follow-up target rule (LIN-3672). `web` stays `web`; a missing
 * target (null, undefined, '') is an orphan loop and goes to `cli`; `cli`
 * stays `cli`. Everything else is refused with `null`: `dash` and `local`
 * cannot be followed up, and (LIN-3677) neither can an unknown string or a
 * non-string, matching the entrances that refuse a target outside
 * SESSION_TARGETS (fail closed). Never throws: each caller owns its
 * consequence for `null`. `deriveFollowUpDispatch` throws, but the CI-wake
 * sweep must not throw per row, so it records a miss instead.
 */
export const followUpTarget = (target) => {
  if (target == null || target === '') return 'cli';
  return isSessionTarget(target) ? target : null;
};

/**
 * LIN-4016: why a target cannot run on the harness it resolved to, or null when it can. Claude Code on the web runs
 * only under Claude Code, so `web` with a harness whose row says it cannot (`web: false`, lib/dispatch-harnesses.js:
 * opencode, Codex) is refused, in words that name it (LIN-4734). A harness with no row is not refused (SD decides). One rule, applied to the RESOLVED harness (the value the
 * preview reports, after a blank is filled from the workspace or a preset), by the session entrance that accepts a
 * fresh run and by the list of targets a harness offers (`targetsFor`). A follow-up, a wake and the proxy lanes are not
 * checked here: they keep their parent's target (`followUpTarget`, LIN-3672), and a refusal there could stall a lineage.
 *
 * @param {{target: string|null|undefined, harness: string|null|undefined}} args
 * @returns {string|null}
 */
export const targetRefusalFor = ({ target, harness }) => {
  const row = harnessRow(harness);
  return target === 'web' && row && !row.web
    ? `Claude Code on the web needs Claude Code, so it does not run with ${row.name}. Choose your runner, or Claude Code as the harness.`
    : null;
};

/** The targets a resolved harness can run, in `DISPATCH_TARGETS` order (the list and the refusal read one rule). */
export const targetsFor = (harness) => DISPATCH_TARGETS.filter((target) => !targetRefusalFor({ target, harness }));

/**
 * LIN-4016: the targets the run control offers for a harness, in the order it shows them: the runner (`cli`), Claude
 * Code on the web where it can run, and Harbour OS (`local`) on localhost only. `dash` is not offered from a run
 * control (LIN-3833 ruling). The browser paints this list; it decides nothing itself.
 *
 * @param {{harness: string|null|undefined, localhost: boolean}} args
 * @returns {string[]}
 */
export const offeredTargetsFor = ({ harness, localhost }) => ['cli', 'web', 'local']
  .filter((target) => targetRefusalFor({ target, harness }) === null && (target !== 'local' || localhost));
