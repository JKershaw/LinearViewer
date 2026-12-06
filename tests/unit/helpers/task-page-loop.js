// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A worker loop as the task page's loader reads it (LIN-4254 piece 5): the one factory the task-page suites share, so a
 * fixture is not copied between them. `over` replaces any field.
 */
import { withStep } from '../../fixtures/legacy-loop-step.js';

export const NOW = new Date('2026-10-06T15:00:00.000Z');
export const PAGE_OPTIONS = { deployInfo: { version: 't', commit: 't' }, featureFlags: {}, workspaces: [] };
const UUID = '11111111-2222-3333-4444-555555555555';

// LIN-4623: built in the legacy per-row words and returned with its step view (tests/fixtures/legacy-loop-step.js), as a
// run read gives a loop; the task page reads the step, never the deleted per-row fields.
export function loop(over = {}) {
  return withStep({
    loopId: 'loop-x', issueIdentifier: 'LIN-50', issueId: UUID, issueTitle: 'T', kind: 'implementation', iteration: 1,
    source: 'history', historyStatus: 'taken', agentState: 'running', target: 'cli',
    dispatchedAt: '2026-10-06T10:00:00.000Z', takenAt: '2026-10-06T10:01:00.000Z', resolvedAt: '2026-10-06T10:01:00.000Z',
    terminalStatus: null, terminalCompletedAt: null, wakeMarker: null, waitingMessage: null, feedback: [],
    telemetry: { runtime: { ms: 1 }, metrics: [], producedArtifacts: [] }, followUpTo: null,
    ...over,
  });
}
