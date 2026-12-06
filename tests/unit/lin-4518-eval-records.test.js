// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4518 (finding-004175cc): the eval's authored records are seeded into a records store and read back as each
 * bundle's trail, as the dense sweep reads them.
 *
 * The sweep hands each bundle its trail, landing and plan-review loop from records, authored by hand beside the fixtures
 * and seeded by scripts/eval/records-context.mjs. This file runs that seeding on the committed sample
 * (tests/fixtures/eval-sample/, LIN-4763): the deliberately synthetic close-out workspace and its authored records. The
 * recorded corpus under scripts/eval/fixtures/ stays in the workshop, where its records are checked against the comment
 * history they were authored from (tests/unit/workshop/lin-4518-eval-records-corpus.test.js).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4518-eval-records.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { seedAuthoredBundles } from './lib/eval-records-seed.js';

const SAMPLE = fileURLToPath(new URL('../fixtures/eval-sample/', import.meta.url));

let harness;
let bundlesOf = [];

before(async () => {
  ({ harness, bundlesOf } = await seedAuthoredBundles(`${SAMPLE}recommend`, `${SAMPLE}recommend-records`));
});

after(async () => {
  await harness?.close();
});

const isApproval = (word) => /^approve/.test(String(word || ''));

describe('the authored records are seeded and read back as each bundle\'s trail (the committed sample)', () => {
  test('the sample\'s sidecar bundles are the two FIX-812 approvals, each with its events and a records context', () => {
    assert.deepEqual(bundlesOf.map((b) => b.id).sort(), ['FIX-812-approve-empty', 'FIX-812-approve-ledger']);
    for (const { id, entry, bundle } of bundlesOf) {
      assert.ok(Array.isArray(entry.events) && entry.events.length > 0, `${id} has its events`);
      assert.ok(bundle.recordsContext, `${id} is handed a records context`);
    }
  });

  test('a review of a task with no PR is on record as a review of its plan, not "not read" (LIN-4518 finding-d3b5b9de)', () => {
    for (const id of ['FIX-812-approve-ledger', 'FIX-812-approve-empty']) {
      const { bundle } = bundlesOf.find((b) => b.id === id);
      const trail = bundle.recordsContext.trail;
      assert.ok(trail, `${id}: the trail is read from records, not handed as null`);
      assert.ok(isApproval(trail.review?.verdict), `${id}: the approve is on record, got ${trail.review?.verdict}`);
      assert.deepEqual(trail.landing, [], `${id}: no change, so no landing`);
    }
  });
});
