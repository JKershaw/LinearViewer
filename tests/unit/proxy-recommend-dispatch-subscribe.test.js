// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-901 — route-level: POST /api/proxy/recommend-and-dispatch subscription is
 * DECLARED on the edge (LIN-900 §6), never reconstructed from `reportsTo`. The old
 * LIN-826 `subscribe` default-on-when-sessioned is removed: an undeclared edge is
 * `terminal-only`, whether or not a reportsTo is present. An explicit
 * `subscription: 'everything'` is honoured; any non-enum value is a 400.
 *
 * The default lives in the route (subscriptionResolved), not the store, so it must
 * be observed at the dispatch seam. We drive the deterministic verb-override path
 * (kind set → no LLM/OpenRouter), capturing the item handed to addItem.
 *
 * Set NODE_ENV before importing the routes so the test-mode short-circuit
 * (token === 'test-token') and module-level rate-limiter skips apply.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createProxyRoutes } from '../../routes/proxy.js';

function buildApp(captured) {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: {
      // LIN-1175: claude-code (default harness) dispatch now fails closed without a
      // mintable token; give the stub a minting createToken like production.
      createToken: async () => ({ token: "test-bootstrap", kind: "bootstrap", scope: "readWrite" }),
      validateToken: async () => ({
        // fixture:LIN-3136
        grants: ['dispatch'], workspaceId: 'ws-acme',
        // /fixture:LIN-3136
        tokenId: 't1', urlKey: 'acme', label: 'test', scope: 'readWrite', createdBy: 'u1'
      })
    },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: 'test-token', reason: 'ok' }),
    getWorkspaceAccessToken: async () => 'test-token',
    getWorkspaceOpenRouterKey: async () => null,
    agentStatusStore: {},
    dispatchQueueStore: {
      addItem: async (urlKey, item) => {
        captured.item = item;
        return { _id: 'disp-1', dispatchedAt: '2026-06-28T00:00:00.000Z', ...item };
      }
    },
    workspaceFromUrl: (req, res, next) => next(),
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    freeTierStore: { tryUse: async () => ({ allowed: true }) }
  }));
  return app;
}

async function call(app, method, path, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const opts = { method: method.toUpperCase(), headers: { Authorization: 'Bearer anything' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const SESSION_ID = '11111111-2222-3333-4444-555555555555';

describe('LIN-901 — recommend-and-dispatch subscription is declared, not reconstructed (§6)', () => {
  test('a sessioned worker with NO declared subscription defaults to terminal-only', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation',
      reportsTo: SESSION_ID
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(captured.item, 'verb-override path must dispatch an item');
    assert.equal(captured.item.reportsTo, SESSION_ID); // LIN-4626: the row's reports-to key (`sessionId` until R3)
    assert.equal(captured.item.subscription, 'terminal-only', 'reportsTo no longer implies a subscription (§6 removes the LIN-826 reconstruction)');
  });

  test('a non-sessioned dispatch with no declared subscription defaults to terminal-only', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.subscription, 'terminal-only');
  });

  test('an explicit subscription:everything is honoured', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation',
      reportsTo: SESSION_ID,
      subscription: 'everything'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.subscription, 'everything', 'the declared edge is honoured');
  });

  test('an explicit subscription:terminal-only is honoured', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation',
      subscription: 'terminal-only'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.subscription, 'terminal-only');
  });

  test('rejects an invalid subscription value with 400 (hard enum, no legacy boolean)', async () => {
    const app = buildApp({});
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation',
      subscription: 'yes'
    });

    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /subscription must be one of/);
  });

  // LIN-4166 — `none` is follow-up only. This lane builds its step input from
  // {...body}, so a body without followUpTo must hit the entrance rule here too.
  test("subscription:'none' without followUpTo is rejected with 400 and dispatches nothing (LIN-4166)", async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1',
      kind: 'implementation',
      subscription: 'none'
    });

    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, "subscription 'none' requires followUpTo");
    assert.equal(captured.item, undefined, 'nothing is dispatched on a refused none');
  });

  // LIN-1118 — reportsTo is an opaque string here too. This route had NO negative
  // reportsTo coverage before; without it the relaxation reads as removing the
  // guard rather than replacing it.
  test('a composite reportsTo is accepted and forwarded verbatim (LIN-1118)', async () => {
    const captured = {};
    const app = buildApp(captured);
    const composite = 'LIN-1117-autopilot-standalone-2026-07-07';
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', reportsTo: composite
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.reportsTo, composite); // LIN-4626: the row's reports-to key (`sessionId` until R3)
  });

  test('an existing UUID reportsTo is still accepted (pure relaxation)', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', reportsTo: SESSION_ID
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.reportsTo, SESSION_ID); // LIN-4626: the row's reports-to key (`sessionId` until R3)
  });

  test('rejects a malformed reportsTo with 400 (LIN-1118)', async () => {
    for (const [reportsTo, pattern] of [
      ['', /^reportsTo must not be empty/],
      ['a'.repeat(129), /^reportsTo exceeds maximum length of 128/],
      ['a\nb', /^reportsTo contains invalid characters/],
      ['__meta__', /^reportsTo must not be a reserved value/],
      [42, /^reportsTo must be a string/]
    ]) {
      const captured = {};
      const app = buildApp(captured);
      const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
        issueIdentifier: 'TEST-1', kind: 'implementation', reportsTo
      });

      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(reportsTo)}, got ${res.status}`);
      assert.match(res.body.error, pattern);
      assert.equal(captured.item, undefined, 'nothing is dispatched on a rejected reportsTo');
    }
  });

  test('queueIfBusy is forwarded blindly and never defaulted on this path', async () => {
    const captured = {};
    const app = buildApp(captured);

    // Omitted → false (not defaulted true even for a sessioned worker).
    await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', reportsTo: SESSION_ID
    });
    assert.equal(captured.item.queueIfBusy, false, 'queueIfBusy is not defaulted on recommend-and-dispatch');

    // Explicit true → forwarded.
    await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', reportsTo: SESSION_ID, queueIfBusy: true
    });
    assert.equal(captured.item.queueIfBusy, true, 'explicit queueIfBusy:true is forwarded');
  });
});

// LIN-2075 — `repo` used to collapse non-string / over-length / dangerous-chars
// into a bare 'repo is invalid', the same defect as kickoff's goal/repo (see
// proxy-autopilot-variant.test.js). It now routes through the shared
// validateOpaqueDispatchField helper with reportReceivedLength:true, mirroring
// the model/harness calls a few lines below it in this same handler.
//
// LIN-3333: the project `repo=` derivation and the workspace-repo guard are gone, so
// the stored `repo` is exactly the explicit caller value (or null) — never a
// project-derived one.
describe('LIN-2075 — recommend-and-dispatch repo validation messages', () => {
  test('a non-string repo is rejected with 400', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', repo: 42
    });

    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /repo must be a string/);
    assert.equal(captured.item, undefined, 'nothing is dispatched on a rejected repo');
  });

  test('an over-length repo is rejected naming the cap and received length', async () => {
    const captured = {};
    const app = buildApp(captured);
    const repo = 'x'.repeat(1001);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', repo
    });

    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'repo exceeds maximum length of 1000 (got 1001)');
    assert.equal(captured.item, undefined, 'nothing is dispatched on a rejected repo');
  });

  test('a repo with dangerous control characters is rejected with 400', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', repo: 'my-org/my-repo\x00'
    });

    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /repo contains invalid characters/);
    assert.equal(captured.item, undefined, 'nothing is dispatched on a rejected repo');
  });

  test('an explicit repo is accepted and stored verbatim (LIN-537; nothing project-derived exists to compete with it, LIN-3333)', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', repo: 'my-org/my-repo'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(captured.item.repo, 'my-org/my-repo');
  });

  test('repo: null is accepted as absent and stored as null (no project derivation — LIN-3333)', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation', repo: null
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.strictEqual(captured.item.repo, null, 'nothing is derived from the project anymore');
  });

  test('an omitted repo stores null (no project derivation — LIN-3333)', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-1', kind: 'implementation'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.strictEqual(captured.item.repo, null);
  });

  test('an omitted repo with no project-derived repo either resolves to null', async () => {
    const captured = {};
    const app = buildApp(captured);
    const res = await call(app, 'post', '/api/proxy/recommend-and-dispatch', {
      issueIdentifier: 'TEST-4', kind: 'implementation'
    });

    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.strictEqual(captured.item.repo, null);
  });
});
