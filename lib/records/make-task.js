// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4708: make a task from an open finding, the one body behind every "Make a task" a person presses: the project backlog's
 * (routes/project-page.js, LIN-4494) and the Notes page's (routes/notes-page.js). Only the precondition differs, so each caller
 * passes its own (`admits`): the backlog takes a finding addressed to the project, Notes one addressed to the signed-in person.
 *
 * Two writes through the one checked pipeline (lib/records/writes.js, injected as `writes`): the task, addressed to the project,
 * then the finding's end into it (`handed-on`). The task's id derives from the finding's (`fixedIdOf`, lib/records/refs.js), so a
 * retry after a failed end finds the task it made and does not make a second (docs/areas/records.md). Pure over its injected
 * store and writer: it imports only the derived-id rule and the kinds.
 */
import { fixedIdOf } from './refs.js';
import { KINDS } from './check.js';

const PROJECT = KINDS.addressees.project;

/**
 * @param {object} deps
 * @param {{current: Function}} deps.recordsStore
 * @param {{add: Function, end: Function}} deps.writes - createRecordWrites
 * @param {string} deps.urlKey
 * @param {string} deps.id - the finding's record id
 * @param {string} deps.by - the writer (`person:<canonical account>`)
 * @param {(finding: object) => boolean} deps.admits - the caller's precondition, over the open finding's current version
 * @param {string} deps.refusal - the words a finding the precondition refuses is answered with
 * @param {string} deps.reason - the end's reason, naming where the task was made from
 * @returns {Promise<{taskId: string}|{refused: string}>} nothing is written when refused before the first write
 */
export async function makeTaskOfFinding({ recordsStore, writes, urlKey, id, by, admits, refusal, reason }) {
  const finding = await recordsStore.current(urlKey, id);
  if (!finding || finding.kind !== 'finding' || finding.state !== 'open' || !admits(finding)) return { refused: refusal };
  const taskId = fixedIdOf('task', finding.id, 'make-task');
  const words = finding.fields?.says || finding.fields?.how || finding.id;
  const made = await writes.add({ urlKey, kind: 'task', input: { 'done-when': words, to: PROJECT }, by, fixedId: taskId });
  if (made.problems) return { refused: made.problems[0]?.message || 'refused' };
  const ended = await writes.end({ urlKey, id: finding.id, input: { state: 'handed-on', reason, into: taskId }, by });
  if (ended.problems) return { refused: ended.problems[0]?.message || 'refused' };
  return { taskId };
}
