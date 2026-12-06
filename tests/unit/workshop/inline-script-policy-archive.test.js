// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3420 — structural witness for the app CSP over the real archive (moved from
 * tests/unit/inline-script-policy.test.js by LIN-4762, LIN-4608 P2).
 *
 * `/archive/:n` sends docs/archive/*.html as text/html, so APP_CSP applies: every inline script in them must be pinned
 * or the browser blocks it. The archive is private material the public tree does not ship (plan-c5bab815 decision 1);
 * the rendered pages and the source sweep stay in tests/unit/inline-script-policy.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/inline-script-policy-archive.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCovered } from '../helpers/csp-coverage.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

describe('verbatim archive HTML served by /archive/:n', () => {
  // The route sendFile's docs/archive/*.html as text/html, so APP_CSP applies:
  // every inline script in them must be pinned or the browser blocks it.
  const dir = join(ROOT, 'docs/archive');
  const files = readdirSync(dir).filter(n => n.endsWith('.html'));

  test('there are archives to check', () => {
    assert.ok(files.length >= 9);
  });

  for (const name of files) {
    test(`archive ${name}: every inline script is in script-src, no on*= handler`, () => {
      assertCovered(`archive ${name}`, readFileSync(join(dir, name), 'utf8'));
    });
  }
});
