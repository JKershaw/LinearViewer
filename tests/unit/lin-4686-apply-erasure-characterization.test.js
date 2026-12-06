// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4686: a characterization of `applyErasure`'s writes, pinned BEFORE its delete steps moved into the shared
 * `deleteInventoryRows` (lib/account-erasure.js) that the abandoned local-account sweep also calls.
 *
 * The golden (tests/fixtures/lin-4686-apply-erasure-trace.json) was recorded against the code before that change
 * (825240afb). It holds, for a Full and a Standard erasure of the two-tenant seed (tests/fixtures/erasure-seed.js):
 *   - every write in order: collection, method, filter (and update), so the order of steps, which collections are
 *     touched, and each query's shape are pinned;
 *   - the `onStep` calls in order (including one `account-deleted` per account, aliases first);
 *   - the receipt (removed, anonymised and cancelled counts, the final recount);
 * and, for a driver failure planted at each delete step, the error's code, step, collection and message (which
 * carries the resume form).
 *
 * Regenerate only when a change to these writes is intended and reviewed:
 *   UPDATE_LIN4686_ERASURE_GOLDEN=1 node scripts/run-unit-tests.mjs tests/unit/lin-4686-apply-erasure-characterization.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { buildErasureSeed, seedDb, PERSON } from '../fixtures/erasure-seed.js';
import { INVENTORY, planErasure, applyErasure } from '../../lib/account-erasure.js';

const GOLDEN = fileURLToPath(new URL('../fixtures/lin-4686-apply-erasure-trace.json', import.meta.url));
const UPDATE = process.env.UPDATE_LIN4686_ERASURE_GOLDEN === '1';
const WRITES = new Set(['deleteMany', 'deleteOne', 'updateMany', 'updateOne', 'insertOne', 'insertMany', 'replaceOne', 'findOneAndDelete', 'findOneAndUpdate', 'findOneAndReplace', 'bulkWrite']);

const harness = createMangoTmpdir('lin-4686-char-');
before(() => harness.connect());
after(() => harness.close());

/** JSON with a RegExp as `/source/flags` and a Date as a fixed marker (timestamps differ per run). */
function normalise(value) {
  return JSON.parse(JSON.stringify(value, function replacer(key, v) {
    const raw = this[key];
    if (raw instanceof RegExp) return `/${raw.source}/${raw.flags}`;
    if (raw instanceof Date) return '<date>';
    return v;
  }));
}

/**
 * A db whose collections record every write call (the real engine still does every write), and can fail one.
 * `fail` is `{collection, method}`: that call throws a driver-shaped error instead of running.
 */
function recordingDb(db, { fail = null } = {}) {
  const writes = [];
  const wrap = (name, collection) => new Proxy(collection, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!WRITES.has(prop)) return value.bind(target);
      return (...args) => {
        if (fail && fail.collection === name && fail.method === prop) {
          const err = new Error('planted driver failure');
          err.name = 'MongoServerError';
          err.code = 11600;
          return Promise.reject(err);
        }
        const [filter, second] = args;
        // An insert's document carries timestamps and generated fields; its _id says which row it is.
        const shape = prop === 'insertOne' ? { _id: filter?._id } : { filter, ...(second && /update|replace/i.test(prop) ? { update: second } : {}) };
        writes.push(normalise({ collection: name, method: prop, ...shape }));
        return value.apply(target, args);
      };
    }
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name) => wrap(name, target.collection(name));
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { db: proxy, writes };
}

async function run(level, { fail = null } = {}) {
  const raw = harness.freshDb();
  await seedDb(raw, buildErasureSeed(INVENTORY));
  const plan = await planErasure({ db: raw, level, root: { email: PERSON.email }, target: 'char' });
  const { db, writes } = recordingDb(raw, { fail });
  const steps = [];
  const onStep = (name, detail) => { steps.push(detail ? `${name}:${JSON.stringify(detail)}` : name); };
  try {
    const receipt = await applyErasure({ db, plan, onStep, settleMs: 0 });
    return { writes, steps, receipt: normalise(receipt) };
  } catch (err) {
    return { writes, steps, error: { name: err.name, code: err.code, step: err.step, collection: err.collection ?? null, message: err.message } };
  }
}

/** One planted failure per delete step of applyErasure, at the level where that step deletes. */
const FAILURES = [
  { label: 'sessions step', level: 'full', fail: { collection: 'sessions', method: 'deleteMany' } },
  { label: 'workspace-data step', level: 'full', fail: { collection: 'local-issues', method: 'deleteMany' } },
  { label: 'group-rows step', level: 'standard', fail: { collection: 'proxy-tokens', method: 'deleteMany' } },
  { label: 'group-rows step, the edges', level: 'full', fail: { collection: 'account-workspaces', method: 'deleteMany' } },
  { label: 'accounts step', level: 'full', fail: { collection: 'accounts', method: 'deleteOne' } }
];

async function observe() {
  const out = { full: await run('full'), standard: await run('standard'), failures: {} };
  for (const f of FAILURES) out.failures[f.label] = await run(f.level, { fail: f.fail });
  return out;
}

describe('LIN-4686: applyErasure writes exactly what it wrote before the shared delete step', () => {
  test('writes, steps, receipt and planted-failure errors match the golden recorded on the old code', async () => {
    const observed = await observe();
    if (UPDATE) {
      writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 2)}\n`);
      return;
    }
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
    assert.deepEqual(observed.full.steps, golden.full.steps, 'Full: step order');
    assert.deepEqual(observed.full.writes, golden.full.writes, 'Full: every write, in order, with its filter');
    assert.deepEqual(observed.full.receipt, golden.full.receipt, 'Full: receipt');
    assert.deepEqual(observed.standard.steps, golden.standard.steps, 'Standard: step order');
    assert.deepEqual(observed.standard.writes, golden.standard.writes, 'Standard: every write, in order, with its filter');
    assert.deepEqual(observed.standard.receipt, golden.standard.receipt, 'Standard: receipt');
    for (const f of FAILURES) {
      assert.deepEqual(observed.failures[f.label], golden.failures[f.label], `planted failure at the ${f.label}`);
    }
  });

  test('the golden is not vacuous: it pins deletes in every delete step and an error per planted failure', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
    const deleted = new Set(golden.full.writes.filter((w) => w.method.startsWith('delete')).map((w) => w.collection));
    for (const c of ['sessions', 'local-issues', 'workspaces', 'proxy-tokens', 'account-workspaces', 'accounts']) {
      assert.ok(deleted.has(c), `the Full trace deletes from ${c}`);
    }
    for (const f of FAILURES) {
      const e = golden.failures[f.label].error;
      assert.ok(e && e.code === 'DRIVER_ERROR' && e.collection === f.fail.collection, `${f.label}: a DRIVER_ERROR naming ${f.fail.collection}`);
    }
  });
});
