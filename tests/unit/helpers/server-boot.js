// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Helpers for the tests that boot the real `server.js` as a child process (the
 * boot refusals: LIN-619 SESSION_SECRET, LIN-4073 LINEAR_ACCESS_TOKEN, LIN-4661
 * CREDENTIAL_ENCRYPTION_KEY, LIN-4679 NODE_ENV). One copy, so each boot test does not carry its own.
 */
import { once } from 'node:events';
import { createServer } from 'node:net';

// Asks the OS for a free loopback port, then releases it for the server to bind.
export async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

// Polls `predicate` every 100ms; throws `describeFailure()` after `timeoutMs`.
export async function waitFor(predicate, timeoutMs, describeFailure) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(describeFailure());
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
