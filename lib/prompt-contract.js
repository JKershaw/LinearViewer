// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The stage contract (LIN-3292): the exact formats later steps parse, appended
 * by code after a stage's body (finishStagePrompt), so no template prose repeats
 * them and each is said once. Each line names a reader; a format with no reader
 * stays out. The lines are each kind's `contract` on its record (lib/prompts/stage-kinds.js, LIN-4467).
 *
 *   plan           a plan record (`to` its session fit), a finding `to: plan-review`   lib/records/plan-facts.js
 *   plan-review    a verdict record (`judgement: plan-review`), findings `to: plan`    lib/records/plan-review-run.js
 *   implementation a change record (`ref` the PR's full URL, `head`)                  lib/records/landing.js
 *   review         a verdict record (`judgement: review`), findings `to: close-out`   lib/records/landing.js
 *
 * LIN-4520: the verdicts are records, so no verdict comment format is a contract, and the close-out summary is quoted
 * from its run record's account (finding-9d0c053a), so it has none either. A read-only tracker takes no writes, so it
 * gets no contract.
 */
import { STAGE_KINDS } from './prompts/stage-kinds.js';

/**
 * The contract section for a template key, or '' for a stage with none.
 * @param {string} templateKey - PROMPT_TEMPLATES key
 * @param {string} identifier - The task's identifier
 * @param {{write?: boolean}} [caps] - Resolved prompt capabilities; no writes, no contract
 */
export function formatStageContract(templateKey, identifier, { write = true } = {}) {
  const lines = Object.hasOwn(STAGE_KINDS, templateKey) ? STAGE_KINDS[templateKey].contract : null;
  if (!lines || !write) return '';
  return `\n\n## Formats Later Steps Read\n\n${lines(identifier).map(l => `- ${l}`).join('\n')}`;
}
