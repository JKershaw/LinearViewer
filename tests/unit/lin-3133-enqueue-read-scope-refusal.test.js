// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3133 (T1) — the enqueue read-scope refusal witness.
 *
 * T1 threads `requireGrant` into the kickoff and dispatch sub-routers inertly
 * (declared, unused). Acceptance criterion (b) says a `scope:'read'` token still
 * gets today's `requireWriteScope` 403 on the four enqueue POSTs, and a
 * `readWrite` token still enqueues. Research found no test that drives a `read`
 * token through any of the four, so this is a pure addition closing that gap.
 *
 * Built through the real composer (`buildApp`/`BASE_DEPS`) with a local
 * `validateToken` override, so the `read`/`readWrite` decision is made where
 * production makes it. The readWrite-no-grants case is the grant gate itself
 * (LIN-3136, T3): a plain readWrite token (no `grants`) is refused 403
 * DISPATCH_GRANT_REQUIRED before the queue, and a readWrite + `dispatch` token
 * still enqueues. The `read` cases are unchanged because `requireWriteScope`
 * runs before the grant gate.
 *
 * A `dispatchQueueStore.addItem` spy proves refusal happens BEFORE the enqueue,
 * not merely that the response status is a non-201.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp, call, ACME } from './lib/proxy-fake-deps.js';

// `NODE_ENV=test` plus the BASE_DEPS `test-token` workspace access flips the
// routes' own `isTestMode`, so the readWrite control reaches the enqueue
// deterministically without OpenRouter — the same seam every sibling proxy
// test uses. It does not touch `requireWriteScope`, so the read cases are
// unaffected.
before(() => { process.env.NODE_ENV = 'test'; });

const READ_WRITE_TOKEN_ERROR = 'This endpoint requires a read-write token';

const ENQUEUE_ROUTES = [
  {
    name: 'POST /api/proxy/dispatch',
    path: '/api/proxy/dispatch',
    body: { prompt: 'run me', kind: 'implementation' },
  },
  {
    name: 'POST /api/proxy/recommend-and-dispatch',
    path: '/api/proxy/recommend-and-dispatch',
    // TEST-2 is a leaf in the test-mode mock fixtures, so the control's
    // recommendation resolves without an OpenRouter hop (the read cases 403
    // before any resolution, so the identifier value is inert there).
    body: { issueIdentifier: 'TEST-2' },
  },
  {
    name: 'POST /api/proxy/autopilot/kickoff',
    path: '/api/proxy/autopilot/kickoff',
    body: { goal: 'walk the stack' },
  },
  {
    name: 'POST /api/proxy/periodicals/:id/mint',
    path: '/api/proxy/periodicals/seams-tangles/mint',
    body: {},
  }
];

// Builds the real proxy composer with one local token override and an
// `addItem` spy. `grants` is left undefined for the no-grants cases; the
// readWrite control never declares it either.
function buildEnqueueApp({ scope, grants } = {}) {
  const added = [];
  const app = buildApp({
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    proxyTokenStore: {
      // LIN-1175: a cli-harness dispatch provisions its proxy context by
      // minting a bootstrap token; give the stub a working mint like
      // production so the readWrite control reaches the enqueue.
      createToken: async () => ({ token: 'test-bootstrap', kind: 'bootstrap', scope: 'readWrite' }),
      // fixture:LIN-3136: the kickoff's declared child mint (M1) for a dispatch holder
      mintGrantBootstrap: async () => ({ token: 'test-bootstrap', kind: 'bootstrap', scope: 'readWrite' }),
      // /fixture:LIN-3136
      validateToken: async () => ({
        tokenId: 't1',
        urlKey: ACME,
        label: 'test',
        scope,
        createdBy: 'u1',
        // fixture:LIN-3136: a grant-bearing token always stores the workspace it was owner-checked in
        workspaceId: 'ws-acme',
        // /fixture:LIN-3136
        ...(grants === undefined ? {} : { grants }),
      }),
      listTokens: async () => [],
      describeRejectionCause: async () => null,
    },
    dispatchQueueStore: {
      addItem: async (urlKey, item) => {
        added.push({ urlKey, item });
        return { _id: 'disp-1', dispatchedAt: '2026-09-29T00:00:00.000Z', ...item };
      },
    },
  });
  return { app, added };
}

for (const route of ENQUEUE_ROUTES) {
  for (const grants of [undefined, ['take', 'dispatch']]) {
    const grantLabel = grants === undefined ? 'no grants' : "grants ['take','dispatch']";
    test(`${route.name}: a read token (${grantLabel}) is refused with today's requireWriteScope 403`, async () => {
      const { app, added } = buildEnqueueApp({ scope: 'read', grants });
      const { status, body } = await call(app, 'post', route.path, { body: route.body });
      assert.equal(status, 403, `expected 403, got ${status}: ${JSON.stringify(body)}`);
      assert.deepEqual(body, { error: READ_WRITE_TOKEN_ERROR });
      assert.equal(added.length, 0, 'a read token must never reach the enqueue');
    });
  }

  test(`${route.name}: a readWrite token with no grants is refused 403 DISPATCH_GRANT_REQUIRED (LIN-3136)`, async () => {
    const { app, added } = buildEnqueueApp({ scope: 'readWrite' });
    const { status, body } = await call(app, 'post', route.path, { body: route.body });
    assert.equal(status, 403, `expected 403, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'DISPATCH_GRANT_REQUIRED');
    assert.equal(added.length, 0, 'a grant-less readWrite token never reaches the enqueue');
  });

  test(`${route.name}: a readWrite token with the dispatch grant still enqueues (positive control)`, async () => {
    const { app, added } = buildEnqueueApp({ scope: 'readWrite', grants: ['dispatch'] });
    const { status, body } = await call(app, 'post', route.path, { body: route.body });
    assert.equal(status, 201, `expected 201, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(added.length, 1);
  });
}
