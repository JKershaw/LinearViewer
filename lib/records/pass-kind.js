// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The records layer's pass kind (LIN-4627 moved it here from the retired names table of R1). A pass is one stage's turn inside a
 * step (docs/architecture/runs-and-steps.md): Harbour files a record under the pass that wrote it, and a pass record is
 * stored as kind `pass`. Imports nothing, so any layer may ask it.
 */

/** The kind a pass record carries. */
export const PASS_KIND = 'pass';

/** Whether a record (or a kind string) is a pass. */
export const isPassKind = (kindOrRecord) => (typeof kindOrRecord === 'string' ? kindOrRecord : kindOrRecord?.kind) === PASS_KIND;
