// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3163 (LIN-3157 D): the landed lifetime-retention ruling in the two papers that record it (moved from
 * tests/unit/lifetime-retention-contract-drift.test.js by LIN-4762, LIN-4608 P2).
 *
 * The papers are private material the public tree does not ship (plan-c5bab815 decision 1); the contract, docs and
 * comment guards stay in tests/unit/lifetime-retention-contract-drift.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lifetime-retention-contract-drift.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Collapse whitespace so a phrase split across a line wrap still matches.
const read = (rel) => readFileSync(join(__dirname, '../../..', rel), 'utf8').replace(/\s+/g, ' ');

const STEADY_BASE = read('docs/steady-base.md');
const EFFORT = read('docs/papers/harbour/where-the-effort-goes.md');
const THROUGHPUT = read('docs/papers/harbour/measuring-throughput.md');

describe('lifetime-retention contract language (LIN-3163)', () => {
  test('docs/steady-base.md and the two papers carry the landed ruling', () => {
    assert.match(STEADY_BASE, /LIN-3163/);
    assert.match(EFFORT, /LIN-3163/);
    assert.match(THROUGHPUT, /LIN-3163/);
  });
});
