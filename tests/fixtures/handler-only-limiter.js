// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * For tests that build `createWorkspaceRoutes` and call the `POST /workspace/new`
 * handler (or another route) directly, so no middleware runs. The router
 * refuses to build without a limiter (LIN-4687: no in-memory default), and
 * these tests never reach it, so this one throws if it is ever called rather
 * than counting anything. A test that speaks HTTP through the route uses
 * `tests/fixtures/workspace-new-harness.js`, whose limiter counts in the real
 * shared store.
 */
export function handlerOnlyLimiter() {
  throw new Error('handlerOnlyLimiter was called: this test drives the route through its middleware, so give it a real limiter (tests/fixtures/workspace-new-harness.js)');
}
