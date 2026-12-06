// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3962: GET /workspace/:urlKey/api/dispatch/decision-panel, the owner-only read Home's Change panel calls
 * when it opens. It returns the shared panel's HTML and the job's numbers, priced from the same history read
 * Settings › Models uses, keyed on the kind the server derives (never the step's label).
 *
 * Witnesses: the numbers are keyed on the derived kind; a priced run shows its typical cost and an unpriced run
 * never reads $0; a blank harness judges effort by the harness in force; a stored effort outside the set is kept;
 * the "as Settings sets it" words come from the resolution with the run's own fields cleared; a non-owner is refused.
 *
 * Run with: node --test tests/unit/decision-panel-route.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDispatchRoutes as createDispatchRoutes__unplumbed } from '../../routes/dispatch.js';
import { emptyTable } from '../../lib/model-routing.js';
import { stubLineageIdentity } from '../fixtures/lineage-identity.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const createDispatchRoutes = withDefaults(createDispatchRoutes__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });


// A `[usage]` feedback entry, as the runner posts it. `costUsd` pins a price; omit it to be unpriced.
function usage({ model = 'claude-sonnet-5', costUsd } = {}) {
  const payload = costUsd === undefined ? { model } : { model, costUsd };
  return { kind: 'usage', timestamp: '2026-10-20T10:01:00Z', message: `[usage] ${JSON.stringify(payload)}` };
}
const taken = (kind, id, feedback) => ({ id, status: 'taken', kind, dispatchedAt: '2026-10-20T10:00:00Z', feedback });

// `identity` is the founder lookup's source; it defaults to the history rows, and a test that needs a founder
// outside the read passes it here (LIN-4177: the lookup is uncapped, the history read is windowed).
function buildApp({ owner = true, table = emptyTable(), history = [], identity = history } = {}) {
  const app = express();
  app.use(express.json());
  app.use(createDispatchRoutes({
    dispatchQueueStore: {
      addItem: async () => ({ _id: 'disp-1' }),
      listHistoryWithBodies: async () => ({ items: history, total: history.length }),
      lineageIdentityRows: stubLineageIdentity(() => identity)
    },
    dispatchTokenStore: {},
    workspaceFromUrl: (req, res, next) => {
      // The test token keeps the catalog on its mock path (lib/should-mock-ai.js): no live OpenRouter call.
      req.workspace = { id: 'ws-1', urlKey: req.params.urlKey, accessToken: 'test-token' };
      req.session = { accountId: 'acct-1', linearUserId: 'u1' };
      next();
    },
    userPreferencesStore: {},
    harbourFeedbackTokenStore: null,
    workspacePreferencesStore: { getRoutingTable: async () => table },
    dispatchPresetsStore: { get: async () => null },
    workspaceOwnerCheck: async () => ({ status: owner ? 'owner' : 'not-owner' })
  }));
  return app;
}

async function get(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const PANEL = '/workspace/acme/api/dispatch/decision-panel';

describe('GET /api/dispatch/decision-panel: the numbers are the derived kind\'s own', () => {
  test('the numbers answer for the kind the promptName derives, not for every job', async () => {
    const history = [
      taken('implementation', 'a', [usage({ costUsd: 1.5 })]),
      taken('review', 'b', [usage({ costUsd: 9 })])
    ];
    const { status, body } = await get(buildApp({ history }), `${PANEL}?promptName=implementation`);
    assert.equal(status, 200);
    assert.equal(body.kind, 'implementation');
    assert.equal(body.numbers.runs, 1);
    assert.equal(body.numbers.spendUsd, 1.5);
  });

  test('an explicit kind wins over the promptName, as the preview takes it', async () => {
    const history = [taken('review', 'b', [usage({ costUsd: 9 })])];
    const { body } = await get(buildApp({ history }), `${PANEL}?promptName=implementation&kind=review`);
    assert.equal(body.kind, 'review');
    assert.equal(body.numbers.spendUsd, 9);
  });

  test('a priced run shows its runs and typical cost in the panel', async () => {
    const history = [taken('implementation', 'a', [usage({ costUsd: 1.5 })]), taken('implementation', 'b', [usage({ costUsd: 0.5 })])];
    const { body } = await get(buildApp({ history }), `${PANEL}?promptName=implementation`);
    assert.match(body.html, /\$2\.00 · typical \$1\.00 a run/);
    assert.equal(body.numbers.runs, 2);
  });

  test('an unpriced run is unpriced, never $0, in the numbers and the HTML', async () => {
    const history = [taken('implementation', 'a', [usage({})])];
    const { body } = await get(buildApp({ history }), `${PANEL}?promptName=implementation`);
    assert.equal(body.numbers.priced, 0);
    assert.match(body.html, /unknown/);
    assert.doesNotMatch(body.html, /\$0\.00/);
  });
});

describe('GET /api/dispatch/decision-panel: a straddler is judged by its true kind (LIN-4177)', () => {
  // The lineage's founder is an implementation, 40 days old, outside the 30-day read; its in-window follow-up is a
  // review. The founder is in the lookup only, so the implementation figure has the straddler only when the
  // panel's read is wired to the lookup (routes/dispatch.js), and the review figure has none.
  const founder = { id: 'st', _id: 'st', stepId: 'st', status: 'taken', abort: false, kind: 'implementation', issueIdentifier: 'LIN-42', dispatchedAt: '2026-09-20T10:00:00Z', feedback: [] };
  const followUp = { id: 'st-2', _id: 'st-2', stepId: 'st', status: 'taken', abort: false, kind: 'review', issueIdentifier: 'LIN-99', dispatchedAt: '2026-10-30T10:00:00Z', feedback: [usage({ costUsd: 4 })] };

  test('the implementation figure counts the straddler at its whole total; the review figure does not', async () => {
    const app = buildApp({ history: [followUp], identity: [founder, followUp] });
    const implementation = await get(app, `${PANEL}?promptName=implementation`);
    assert.equal(implementation.body.numbers.runs, 1);
    assert.equal(implementation.body.numbers.spendUsd, 4);
    const review = await get(app, `${PANEL}?promptName=review`);
    assert.equal(review.body.numbers.runs, 0);
  });
});

describe('GET /api/dispatch/decision-panel: what the panel says about the harness, effort and follow', () => {
  test('a blank harness judges effort by the harness in force: opencode from Models hides effort', async () => {
    const table = emptyTable();
    table.jobs.implementation = { harness: 'opencode' };
    const { body } = await get(buildApp({ table }), `${PANEL}?promptName=implementation&surface=home`);
    assert.match(body.html, /data-harness-in-force="opencode"/);
    assert.match(body.html, /data-decision-effort hidden/);
    assert.ok(body.withoutEffort.includes('opencode'), 'Home\'s summary judges effort by the same list, for the draft\'s harness');
  });

  test('a stored effort outside the set is shown as itself and kept', async () => {
    const { body } = await get(buildApp(), `${PANEL}?promptName=implementation&effort=turbo`);
    assert.match(body.html, /<option value="turbo" selected>turbo<\/option>/);
  });

  test('a blank field says what Settings › Models sets it to for this step', async () => {
    const { body } = await get(buildApp(), `${PANEL}?promptName=implementation&surface=home`);
    assert.match(body.html, /<option value=""[^>]*>From Models<\/option>/, 'the option stays short; a 390px select clips a long one');
    assert.match(body.html, /data-decision-hint="harness">Right now: /);
    assert.match(body.html, /data-decision-hint="model">Right now: /);
    assert.match(body.html, /data-decision-hint="effort">Right now: /);
  });

  test('the Home panel has no name attributes: it is a client page, and the draft is not a form post', async () => {
    const { body } = await get(buildApp(), `${PANEL}?promptName=implementation`);
    assert.doesNotMatch(body.html, /\sname="/);
    assert.match(body.html, /data-testid="run-harness"/);
    assert.match(body.html, /data-testid="run-model"/);
    assert.match(body.html, /data-testid="run-effort"/);
  });
});

describe('GET /api/dispatch/decision-panel: a store fault is not a false figure', () => {
  test('a failed history read answers the panel with the numbers unavailable, never "no runs"', async () => {
    const app = express();
    app.use(express.json());
    app.use(createDispatchRoutes({
      dispatchQueueStore: { listHistoryWithBodies: async () => { throw new Error('store down'); } },
      dispatchTokenStore: {},
      workspaceFromUrl: (req, res, next) => { req.workspace = { id: 'ws-1', urlKey: req.params.urlKey, accessToken: 'test-token' }; req.session = { accountId: 'acct-1' }; next(); },
      userPreferencesStore: {},
      harbourFeedbackTokenStore: null,
      workspacePreferencesStore: { getRoutingTable: async () => emptyTable() },
      dispatchPresetsStore: { get: async () => null },
      workspaceOwnerCheck: async () => ({ status: 'owner' })
    }));
    const { status, body } = await get(app, `${PANEL}?promptName=implementation`);
    assert.equal(status, 200);
    assert.equal(body.numbers, null);
    assert.match(body.html, /could not be read just now/);
    assert.doesNotMatch(body.html, /no runs in 30 days/);
  });
});

describe('GET /api/dispatch/decision-panel: refusals', () => {
  test('a non-owner is refused with the preview\'s owner code, not answered', async () => {
    const { status, body } = await get(buildApp({ owner: false }), `${PANEL}?promptName=implementation`);
    assert.equal(status, 403);
    assert.equal(body.code, 'PREVIEW_OWNER_ONLY');
  });
});

// LIN-3987: the words a blank field resolves to name whose default applies, in words, never a raw id or "none".
describe('GET /api/dispatch/decision-panel: the words for what a blank resolves to (LIN-3987)', () => {
  test('under Claude Code the hints say Claude Code, its own model and its own effort', async () => {
    const { body } = await get(buildApp(), `${PANEL}?promptName=implementation&surface=home`);
    assert.match(body.html, /data-decision-hint="harness">Right now: Claude Code<\/span>/);
    assert.match(body.html, /data-decision-hint="model">Right now: Claude Code&#039;s own model<\/span>/);
    assert.match(body.html, /data-decision-hint="effort">Right now: Claude Code&#039;s own effort<\/span>/);
    assert.deepEqual(body.words, { harness: 'Claude Code', model: "Claude Code's own model", effort: "Claude Code's own effort" });
  });

  test('under opencode the hints say opencode through OpenRouter, its default model, and that effort is not used', async () => {
    const table = emptyTable();
    table.jobs.implementation = { harness: 'opencode' };
    const { body } = await get(buildApp({ table }), `${PANEL}?promptName=implementation&surface=home`);
    assert.match(body.html, /data-decision-hint="harness">Right now: opencode through OpenRouter<\/span>/);
    assert.match(body.html, /data-decision-hint="model">Right now: opencode&#039;s default model<\/span>/);
    assert.match(body.html, /data-decision-hint="effort">Right now: not used<\/span>/);
    assert.equal(body.words.effort, 'not used');
  });

  test('no hint, heading or words names a raw harness id, a bare alias or "none"', async () => {
    const table = emptyTable();
    table.jobs.implementation = { harness: 'opencode', model: 'openai/gpt-5.5' };
    const { body } = await get(buildApp({ table }), `${PANEL}?promptName=implementation`);
    const hints = [...body.html.matchAll(/data-decision-hint="[a-z]+">([^<]*)</g)].map((m) => m[1]).join(' | ');
    // The harness's name is "opencode through OpenRouter"; a bare `opencode` (the id) is what must not appear.
    assert.doesNotMatch(hints, /\bclaude-code\b|\bopencode(?! through)\b|\bnone\b|\bsonnet\b|\bopus\b|\bhaiku\b|\bfable\b/);
    assert.doesNotMatch(JSON.stringify(body.words), /\bclaude-code\b|\bopencode(?! through)\b|\bnone\b/);
  });
});


// LIN-3987 review, finding 1: the panel answers for the harness the draft chose. A blank field's words and hints name the
// default of the harness in force, so a harness switched on Home never leaves the other harness's default on screen.
describe('GET /api/dispatch/decision-panel: the words follow the harness the draft chose (LIN-3987 review)', () => {
  test('a chosen opencode names its default model and "not used" effort, not Claude Code\'s', async () => {
    const { body } = await get(buildApp(), `${PANEL}?promptName=implementation&surface=home&harness=opencode`);
    assert.match(body.html, /data-decision-hint="model">Right now: opencode&#039;s default model<\/span>/);
    assert.match(body.html, /data-decision-hint="effort">Right now: not used<\/span>/);
    assert.equal(body.words.model, "opencode's default model");
    assert.equal(body.words.effort, 'not used');
  });

  test('a chosen Claude Code under a Models opencode names Claude Code\'s own effort, not "not used"', async () => {
    const table = emptyTable();
    table.jobs.implementation = { harness: 'opencode' };
    const { body } = await get(buildApp({ table }), `${PANEL}?promptName=implementation&surface=home&harness=claude-code`);
    assert.match(body.html, /data-decision-hint="effort">Right now: Claude Code&#039;s own effort<\/span>/);
    assert.equal(body.words.effort, "Claude Code's own effort");
  });

  test('a blank harness still answers for the harness Settings resolves, opencode from Models', async () => {
    const table = emptyTable();
    table.jobs.implementation = { harness: 'opencode' };
    const { body } = await get(buildApp({ table }), `${PANEL}?promptName=implementation&surface=home`);
    assert.equal(body.words.harness, 'opencode through OpenRouter');
    assert.equal(body.words.model, "opencode's default model");
  });
});
