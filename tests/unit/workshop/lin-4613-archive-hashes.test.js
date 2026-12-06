// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4613 — the real archive's inline scripts are hashed into the app CSP (split from
 * tests/unit/lin-4613-local-sign-in-boot.test.js by LIN-4762, LIN-4608 P2).
 *
 * `archiveScriptHashes()` reads docs/archive/ by default. The public tree holds the archive back, so there it returns
 * none (tested beside the boot); the workshop holds it, so the editions' scripts must be found. The archive is private
 * material (plan-c5bab815 decision 1).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4613-archive-hashes.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { archiveScriptHashes, INLINE_SCRIPT_HASHES } from '../../../lib/security-headers.js';

describe('the archive and the security headers (LIN-4613)', () => {
  test('the real archive is hashed, and every hash is in the app CSP', () => {
    const hashes = archiveScriptHashes();
    assert.ok(hashes.length > 0, 'the real archive is still hashed');
    for (const hash of hashes) assert.ok(INLINE_SCRIPT_HASHES.includes(hash), `${hash} is pinned`);
  });
});
