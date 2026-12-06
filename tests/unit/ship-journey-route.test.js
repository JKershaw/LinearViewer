// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for routes/ship-journey.js — LIN-4647 close-out (finding-8e9647c8).
 *
 * The Ship Journey page reads current issue state through the raw provider read
 * (`fetchRawProjects`), and like every other page read it must hand that read the
 * session's accountId (fetchRawProjects uses it for the secondary-binding re-mint).
 * Behavioural: drives the real route handler with a FAKE read that records its
 * arguments, so dropping the accountId argument turns this red.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/ship-journey-route.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createShipJourneyRoutes } from '../../routes/ship-journey.js';

function getHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
  };
}

function makeRouter(fetchRawProjects) {
  return createShipJourneyRoutes({
    // Pass-through: the route's own middleware step is not under test here.
    workspaceFromUrl: (req, res, next) => next(),
    reportHistoryStore: { listFull: async () => [] },
    fetchRawProjects,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({}),
  });
}

function makeReq({ accountId }) {
  return {
    workspace: { urlKey: 'acme' },
    session: { accountId, workspaces: [], features: { shipJourney: true } },
  };
}

describe('routes/ship-journey.js — the raw read gets the session accountId (LIN-4647)', () => {
  test('passes req.session.accountId as the read\'s fourth argument', async () => {
    const calls = [];
    const fetchRawProjects = async (...args) => {
      calls.push(args);
      return { issues: [], truncated: false, cappedTiers: [], failedTiers: [] };
    };
    const handler = getHandler(makeRouter(fetchRawProjects), 'get', '/workspace/:urlKey/ship-journey');
    const res = makeRes();

    await handler(makeReq({ accountId: 'acct-1' }), res);

    assert.equal(res.statusCode, 200, 'the page renders');
    assert.equal(res.redirectedTo, null, 'the feature gate let the request through');
    assert.equal(calls.length, 1, 'the page reads the raw projects once');
    assert.equal(calls[0][0].urlKey, 'acme', 'the read is for the request\'s workspace');
    assert.equal(calls[0][3]?.accountId, 'acct-1');
  });
});
