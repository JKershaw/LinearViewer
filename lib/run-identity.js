// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4492: run identity, the one leaf the dispatch factory reads for it.
 *
 * Before LIN-4492 a run's id was minted inside `addItem`, after its prompt was finalized, so an
 * autopilot kickoff had no way to learn its own id until the store appended a block naming it
 * (the store appended a self-reference block; that function is deleted). The factory now allocates every row's id before the
 * prompt is finalized, so the id is known in the prompt itself. Two things follow, and both live here:
 *
 * - `startsRunRow` (a kind's `startsRun`, plus a fresh autopilot kickoff) and `passIdFor`: which rows start a run. A run's id is its row's own id, so
 *   the preamble can name it ("your run: <id>") and a credential minted for the row can carry it.
 * - `withAutopilotSessionHeading`: the `## Your autopilot session id` block a body-supplied autopilot
 *   kickoff needs (its prose checks for this exact heading, lib/prompts/autopilot-kickoff.js). The bytes
 *   are the ones the store appended before LIN-4492; the factory now appends them to the finalized prompt,
 *   where the store used to.
 *
 * A fresh autopilot kickoff starts its run (LIN-4531): it is the coordinator, and it asks by record, which needs a run to be
 * filed under. A kickoff's follow-up is a message into the run it resumes, so it starts none. Their id still comes before their prompt.
 *
 * A run (`passId`) is not the other grouping ids a row carries. `reportsTo` and `runId` group an
 * autopilot's work; `stepId` anchors a runner session's lineage; `runOf` (lib/dispatch-store.js) is the lineage
 * a row's stop state is read from. A run is narrower: the one stage session a write is filed under. A stage row and
 * its leftover share a lineage but are two runs (lib/run-lineage.js reads the lineage through the run's own row).
 */
import { STAGE_KINDS } from './prompts/stage-kinds.js';
import { LEFTOVER_KIND } from './dispatch-fields.js';
import { DISPATCH_PERIODICAL_KINDS } from './prompt-templates.js';

/**
 * Does a row of this kind start a run, whatever its follow-up? Every stage kind (STAGE_KINDS), the leftover and the
 * Periodical row do. No other kind does by kind alone: a fresh autopilot kickoff starts one by `startsRunRow` (its
 * follow-up starts none), and kind-less `custom`/`work` rows, collective and chat start none. A follow-up of a
 * `custom` kind belongs to the run it resumes instead (see `passIdFor`). Ask `startsRunRow` of a row.
 * @param {string|null|undefined} kind
 * @returns {boolean}
 */
export function startsRun(kind) {
  if (typeof kind !== 'string' || !kind) return false;
  return Object.prototype.hasOwnProperty.call(STAGE_KINDS, kind)
    || kind === LEFTOVER_KIND
    || DISPATCH_PERIODICAL_KINDS.includes(kind);
}

/**
 * A FRESH autopilot kickoff: `kind: 'autopilot'` with no `followUpTo`. The one rule both the run it starts (`startsRunRow`) and the
 * session-id block it carries (`kickoffHeadingFor`) go by, so the two cannot disagree on which rows are kickoffs.
 * @param {{kind: string|null, followUpTo?: string|null}} row
 * @returns {boolean}
 */
export function isFreshKickoff({ kind, followUpTo = null }) {
  return kind === 'autopilot' && !followUpTo;
}

/**
 * LIN-4531: does this dispatch row start a run? `startsRun(kind)`, plus a FRESH autopilot kickoff (one with no `followUpTo`):
 * the coordinator asks by record, and a record is filed under a run. A follow-up of a kickoff is not a run root.
 * @param {{kind: string|null, followUpTo?: string|null}} row
 * @returns {boolean}
 */
export function startsRunRow({ kind, followUpTo = null }) {
  return startsRun(kind) || isFreshKickoff({ kind, followUpTo });
}

/**
 * The run a dispatch row belongs to. A row that starts a run is its own run (`startsRunRow`). Any other row belongs to the
 * run it resumes (`resumedPassId`, the follow-up parent's run; null for a fresh row or a parent with no run).
 * Everything else belongs to none. `followUpTo` is the row's follow-up parent, if any: it decides only whether an
 * `autopilot` row is a fresh kickoff. A follow-up row of a stage kind starts its own run like any stage row; only a
 * follow-up of a non-stage kind (a `custom` resume or wake) joins the run it resumes (LIN-4416 corrected this comment).
 * @param {{kind: string|null, id: string, resumedPassId?: string|null, followUpTo?: string|null}} row
 * @returns {string|null}
 */
export function passIdFor({ kind, id, resumedPassId = null, followUpTo = null }) {
  if (startsRunRow({ kind, followUpTo })) return id;
  return resumedPassId || null;
}

/**
 * The autopilot kickoff's own id block (LIN-599, LIN-4025, LIN-1737 B1), applied to a fresh kickoff only
 * (`kind: 'autopilot'` with no `followUpTo`): a follow-up is a message delivered into a session that
 * already holds its id.
 * @param {string} prompt - the finalized prompt
 * @param {string} kind - the row's effective kind
 * @param {string|null} followUpTo - the row's follow-up parent, if any
 * @param {string} id - the row's own id, allocated before the prompt
 * @returns {string}
 */
export function kickoffHeadingFor(prompt, kind, followUpTo, id) {
  return isFreshKickoff({ kind, followUpTo }) ? withAutopilotSessionHeading(prompt, id) : prompt;
}

/**
 * The prompt block naming the autopilot's own id. The block the store appended before LIN-4492, except that it
 * teaches the reports-to field's new name, `reportsTo` (LIN-4624): every worker dispatch, kickoff and liveness nudge an
 * autopilot sends carries it, so an autopilot taught `sessionId` keeps the R1 inputs' old-name counts above zero and
 * R4's gate never starts. The heading text stays: the kickoff prose looks for it by name.
 */
export function withAutopilotSessionHeading(prompt, sessionId) {
  return `${prompt}

---

## Your autopilot session id

This run's own dispatch id — your **session id** — is \`${sessionId}\`. This is the
id to use: it **overrides any other session id mentioned earlier in this prompt**
(e.g. a standalone kickoff's placeholder, minted before this dispatch existed). Pass
\`${sessionId}\` as \`reportsTo\` on **every** worker dispatch you issue this run: every
\`POST /recommend-and-dispatch\`, every plain \`POST /dispatch\`, and any \`followUpTo\`
liveness nudge. That explicit link is what groups all the work you spawn into this
one autopilot session.`;
}
