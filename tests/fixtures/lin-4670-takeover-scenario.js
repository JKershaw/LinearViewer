// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4670: the takeover scenarios (a fresh root run on a ticket overtakes older waits), as stored history rows, for
 * the replay of `selectSupersededCloses` (tests/unit/lineage-closure.test.js) and the backfill
 * (tests/unit/lineage-close-backfill.test.js). The same shapes as the surface witness
 * (tests/unit/lin-4670-superseded-wait.test.js, LIN-4647's shape), which imports these builders.
 *
 * Times are relative to the real clock at import: the step-state rule reads it (15-minute activity).
 */
import { recomputeLineageRows } from '../../lib/step-state.js';

export const TICKET = 'LIN-4647';
export const OWNER = 'acct-owner';
export const NOW = Date.now();
/** A time `min` minutes before the fixture's now. */
export const ago = (min) => new Date(NOW - min * 60_000);
export const BLOCKED_TEXT = '[blocked] Waiting for PR #2580 to merge before the next beat.';

export const progress = (step, min, text = 'working on it') => ({ message: text, kind: 'progress', stepId: step, timestamp: ago(min) });
export const marker = (step, min, text) => ({ message: text, stepId: step, timestamp: ago(min) });

export function takenDoc(id, { kind, dispatched, issue = TICKET, urlKey, feedback = [], ...rest }) {
  const at = new Date(dispatched.getTime() + 30_000);
  return {
    _id: id, urlKey, prompt: 'work', promptName: kind, kind, target: 'cli', issueIdentifier: issue, issueUrl: null,
    dispatchedAt: dispatched, dispatchedBy: OWNER, takenAt: at, resolvedAt: at, status: 'taken', followUpTo: null,
    reportsTo: null, abort: false, cascade: false, sessionId: null, bookkeeping: null, feedback,
    expiresAt: new Date('2099-01-01T00:00:00.000Z'), ...rest
  };
}
export const supervisorDoc = (id, o) => takenDoc(id, { kind: 'autopilot', stepId: id, passId: id, ...o });
export const workerDoc = (id, sup, o) => takenDoc(id, { kind: 'implementation', reportsTo: sup, sessionId: sup, stepId: id, passId: id, ...o });
export const wakeDoc = (id, sup, o) => takenDoc(id, { kind: 'wake', followUpTo: sup, reportsTo: sup, stepId: sup, passId: sup, ...o });

/** LIN-4647's shape: a supervisor on the ticket, two workers that ended, a handed-on wake, a newest wake `[blocked]`. */
export function lin4647Docs({ urlKey, issue = TICKET, prefix = 'old' }) {
  const sup = `${prefix}-sup`;
  return [
    supervisorDoc(sup, { urlKey, issue, dispatched: ago(240), feedback: [progress(sup, 239, 'Reading the ticket')] }),
    workerDoc(`${prefix}-survey`, sup, { urlKey, issue, kind: 'survey-task', dispatched: ago(230), feedback: [progress(`${prefix}-survey`, 225), marker(`${prefix}-survey`, 200, '[done] surveyed')] }),
    wakeDoc(`${prefix}-wake-1`, sup, { urlKey, issue, dispatched: ago(199), feedback: [progress(sup, 198, 'Dispatching the build')], bookkeeping: { at: ago(148), by: 'closer', reason: 'handed-on' } }),
    workerDoc(`${prefix}-build`, sup, { urlKey, issue, dispatched: ago(197), feedback: [progress(`${prefix}-build`, 190), marker(`${prefix}-build`, 150, '[done] PR opened')] }),
    wakeDoc(`${prefix}-wake-2`, sup, { urlKey, issue, dispatched: ago(149), feedback: [progress(sup, 148, 'Reading the build report'), marker(sup, 120, BLOCKED_TEXT)] })
  ];
}

/** An epic supervisor waiting through a wake filed under the ticket (the wake carries its child's ticket). */
export function epicDocs({ urlKey }) {
  return [
    supervisorDoc('epic-sup', { urlKey, issue: 'LIN-4665', dispatched: ago(240), feedback: [progress('epic-sup', 239, 'Planning the epic')] }),
    workerDoc('epic-child', 'epic-sup', { urlKey, kind: 'autopilot', dispatched: ago(230), feedback: [progress('epic-child', 225), marker('epic-child', 150, '[done] child finished')] }),
    wakeDoc('epic-wake', 'epic-sup', { urlKey, dispatched: ago(149), feedback: [progress('epic-sup', 148), marker('epic-sup', 120, BLOCKED_TEXT)] })
  ];
}

/** A worker of an older run on the ticket, itself waiting (its own step). */
export function waitingWorkerDocs({ urlKey }) {
  return [
    supervisorDoc('w-sup', { urlKey, dispatched: ago(400), feedback: [progress('w-sup', 399), marker('w-sup', 300, '[done] dispatched the worker')] }),
    workerDoc('w-worker', 'w-sup', { urlKey, dispatched: ago(390), feedback: [progress('w-worker', 380), marker('w-worker', 320, '[blocked] Which schema?')] })
  ];
}

/** Insert history docs, then store their step values by the rule, as a live store holds them. */
export async function seedHistory(history, docs) {
  for (const d of docs) await history.insertOne(structuredClone(d));
  const byKey = new Map();
  for (const d of docs) { if (!byKey.has(d.urlKey)) byKey.set(d.urlKey, []); byKey.get(d.urlKey).push(d._id); }
  for (const [key, ids] of byKey) await recomputeLineageRows(history, key, ids, { wholeStep: true });
}
