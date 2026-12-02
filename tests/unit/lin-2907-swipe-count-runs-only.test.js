/**
 * LIN-2907 — the Swipe card's "Dispatched Sessions [N]" counts runs only, by the rule the Sessions list uses.
 *
 * A `wake` row inherits its triggering child's `issueIdentifier` (LIN-2121), so before this fix every up-chain wake a
 * task's dispatches caused added one to that task's own card count. The list the card opens
 * (`GET /workspace/:urlKey/api/sessions/:identifier`) already lists runs only (`runSessionsOf` → `isRunKind`,
 * LIN-4103 beat 3), so a closed card said N and the open list showed fewer rows.
 *
 * Witnesses:
 *  - W1 `buildSessionCounts` does not count a `wake` row, nor the other rows that are not runs (`custom` "Prompt",
 *    `autopilot`, `periodical`, a row with no kind);
 *  - W2 the card count and the list agree: for one task's rows, `buildSessionCounts` over the workspace read equals
 *    the number of rows the Sessions route lists (the list itself already left wakes out; this pins that it still
 *    does, and that the two surfaces cannot drift apart);
 *  - W3 the wake row does not appear in the list the card opens (`toSessionView` only projects rows the list kept).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-2907-swipe-count-runs-only.test.js
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionCounts } from '../../lib/sessions-view.js';
import { getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { findRouteLayer } from './lib/route-layer.js';

const PATH = '/workspace/:urlKey/api/sessions/:identifier';

before(() => { process.env.NODE_ENV = 'test'; });

const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
const item = (id, minutes, over = {}) => ({
  id, kind: 'implementation', promptName: 'implementation', issueIdentifier: 'LIN-7',
  workspace: { urlKey: 'ws' }, dispatchedAt: minutesAgo(minutes), status: 'done', target: 'cli', feedback: [], ...over,
});

// One task: two real runs, and the rows its dispatches caused that are not runs. The wake carries the triggering
// child's identifier (LIN-2121) and points up at the run that caused it.
const taskRows = () => [
  item('run-1', 50),
  item('wake-1', 45, { kind: 'wake', promptName: 'Prompt', followUpTo: 'run-1' }),
  item('run-2', 40, { kind: 'review', promptName: 'review' }),
  item('wake-2', 35, { kind: 'wake', promptName: 'Prompt', followUpTo: 'run-2' }),
  item('prompt-1', 30, { kind: 'custom', promptName: 'Prompt' }),
  item('ap-1', 25, { kind: 'autopilot', promptName: 'autopilot' }),
];

function stores(history) {
  return {
    dispatchStore: { async listItems() { return []; }, async listHistory() { return { items: history }; } },
    agentStatusStore: { async listStatus() { return { items: [] }; } },
  };
}

async function callSessionsRoute(history) {
  const { dispatchStore, agentStatusStore } = stores(history);
  const router = createWorkspaceApiRoutes({
    workspaceFromUrl: (req, res, next) => next(),
    dispatchQueueStore: dispatchStore,
    agentStatusStore,
  });
  const layer = findRouteLayer(router, 'get', PATH);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const req = { workspace: { urlKey: 'ws' }, params: { urlKey: 'ws', identifier: 'LIN-7' }, query: {} };
  const res = {
    statusCode: 200, jsonBody: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.jsonBody = body; return this; },
  };
  await handler(req, res, (err) => { if (err) throw err; });
  return res;
}

describe('W1 buildSessionCounts counts runs only', () => {
  test('a wake row does not add to the triggering task\'s count', () => {
    const loops = [
      { issueIdentifier: 'LIN-7', kind: 'implementation' },
      { issueIdentifier: 'LIN-7', kind: 'wake', followUpTo: 'run-1' },
      { issueIdentifier: 'LIN-7', kind: 'wake', followUpTo: 'run-1' },
    ];
    assert.deepEqual(buildSessionCounts(loops), { 'LIN-7': 1 });
  });

  test('the other rows that are not runs are not counted either; a task with no run has no entry', () => {
    const loops = [
      { issueIdentifier: 'LIN-7', kind: 'review' },
      { issueIdentifier: 'LIN-7', kind: 'custom', promptName: 'Prompt' },
      { issueIdentifier: 'LIN-7', kind: 'autopilot' },
      { issueIdentifier: 'LIN-7', kind: 'periodical' },
      { issueIdentifier: 'LIN-7', kind: null },
      { issueIdentifier: 'LIN-8', kind: 'wake' },
    ];
    assert.deepEqual(buildSessionCounts(loops), { 'LIN-7': 1 });
  });
});

describe('W2/W3 the card count equals the list the card opens', () => {
  test('the workspace read counts 2 for the task, and the Sessions route lists the same 2 runs, no wake', async () => {
    const { dispatchStore, agentStatusStore } = stores(taskRows());
    const loops = await getLoopsForWorkspace('ws', { dispatchStore, agentStatusStore, lean: true });
    // Guard: the wakes reach the workspace read carrying the child's identifier, so the count really meets them.
    assert.equal(loops.filter((l) => l.kind === 'wake' && l.issueIdentifier === 'LIN-7').length, 2, 'both wakes are in the read');

    const counts = buildSessionCounts(loops);
    assert.equal(counts['LIN-7'], 2, 'the card counts the two runs');

    const res = await callSessionsRoute(taskRows());
    assert.equal(res.statusCode, 200);
    const listed = res.jsonBody.sessions;
    assert.deepEqual(listed.map((s) => s.loopId).sort(), ['run-1', 'run-2'], 'the list shows the two runs');
    assert.ok(!listed.some((s) => s.kind === 'wake'), 'no wake row is listed as a session');
    assert.equal(counts['LIN-7'], listed.length, 'the closed card and the open list say the same number');
  });
});
