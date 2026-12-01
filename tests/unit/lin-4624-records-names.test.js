// LIN-4624 (R1 of LIN-4617), beat 3: the records layer's names. A pass record (kind `run` before) answers as `pass`; a
// record's pass (`run` before) and a pass's step (`lineage` before) are answered under both names; `?kind=run` is
// accepted as `pass` and counted. A record stored before R1 (only the old names) still reads, under both names.
// LIN-4626 (R3) flipped what is STORED: kind `pass`, and `step` and `pass` only (during R1's window: kind `run` and
// both names). The two stored-shape tests below say so; what is answered, and what an old record reads as, is unchanged.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { RECORDS_COLLECTION } from '../../lib/records-store.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';
import { oldNameUses, resetOldNameUses } from './helpers/old-name-uses.js';

const URL_KEY = 'records-names-test';
const harness = createMangoTmpdir('lin-4624-records-names-');
let rh;
let tokens;

before(() => harness.connect());
after(() => harness.close());

function credential(req, res, next) {
  const t = tokens[(req.get('authorization') || '').replace(/^Bearer /, '')];
  if (!t) return res.status(401).json({ error: 'no' });
  req.proxyUrlKey = URL_KEY;
  req.proxyOrigin = t.origin ?? null;
  req.proxyPassId = t.passId ?? null;
  req.proxyCreatedBy = t.createdBy ?? null;
  req.proxyWrites = t.writes ?? null;
  req.proxyTokenScope = READ_WRITE;
  next();
}

beforeEach(async () => {
  resetOldNameUses();
  rh = await createRecordsRouteHarness({ harness, urlKey: URL_KEY, tickets: new Map(), people: [{ accountId: 'acc-john', name: 'John' }], authenticate: credential, readTicket: async () => null });
  tokens = { impl: { origin: 'dispatch', passId: 'row-impl', writes: 'implementation' }, john: { origin: 'person', createdBy: 'acc-john' } };
  await rh.store.openRun(URL_KEY, { id: 'row-impl', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
});
afterEach(async () => { if (rh) await rh.close(); rh = null; });

const rawVersions = (id) => rh.db.collection(RECORDS_COLLECTION).find({ urlKey: URL_KEY, id }).toArray();
const valuesUses = () => oldNameUses().values.find((v) => v.input === 'records-find').count;

describe('LIN-4624: a pass record during the window', () => {
  test('is stored as kind pass with its step under the new name only (R3), and answers as kind pass under both names', async () => {
    const [stored] = await rawVersions('row-impl');
    assert.equal(stored.kind, 'pass', 'stored under the new kind since R3');
    assert.equal(stored.step, 'row-root');
    assert.ok(!('lineage' in stored), 'the old name is not stored since R3');
    const view = await rh.get('/api/proxy/records/row-impl', 'john');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    const rec = view.body.record ?? view.body;
    assert.equal(rec.kind, 'pass');
    assert.equal(rec.step, 'row-root');
    assert.equal(rec.lineage, 'row-root');
  });

  test('?kind=run and ?kind=pass find it alike; the old value is counted, the new one is not', async () => {
    const viaOld = await rh.get('/api/proxy/records?kind=run', 'john');
    const viaNew = await rh.get('/api/proxy/records?kind=pass', 'john');
    assert.equal(viaOld.status, 200, JSON.stringify(viaOld.body));
    assert.deepEqual(viaNew.body.records.map((r) => r.id), viaOld.body.records.map((r) => r.id));
    assert.ok(viaOld.body.records.some((r) => r.id === 'row-impl'));
    assert.equal(valuesUses(), 1);
  });

  test('a record filed under the pass stores it under the new name only (R3) and answers it under both names', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', { kind: 'finding', to: 'project', says: 'The footer is off by one.', pass: 'row-impl' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const [stored] = await rawVersions(made.body.id);
    assert.equal(stored.pass, 'row-impl');
    assert.ok(!('run' in stored), 'the old name is not stored since R3');
    assert.equal(made.body.pass ?? made.body.record?.pass, 'row-impl');
    assert.equal(made.body.run ?? made.body.record?.run, 'row-impl');
  });

  test('a record stored before R1 (only run and lineage) still reads, answered under both names', async () => {
    const coll = rh.db.collection(RECORDS_COLLECTION);
    const at = '2026-11-30T10:00:00.000Z';
    await coll.insertOne({ urlKey: URL_KEY, id: 'row-old', v: 1, op: 'add', kind: 'run', at, by: 'review', state: 'open', links: {}, fields: { stage: 'review' }, lineage: 'row-old-root' });
    const run = await rh.store.run(URL_KEY, 'row-old');
    assert.ok(run, 'the old pass reads through the store');
    const view = await rh.get('/api/proxy/records/row-old', 'john');
    const rec = view.body.record ?? view.body;
    assert.equal(rec.kind, 'pass');
    assert.equal(rec.step, 'row-old-root');
    assert.equal(rec.lineage, 'row-old-root');
  });

  // LIN-4626 (R3): after the flip the pass kind is stored as `pass`, but a pass written before the migration's kind phase
  // still carries `run`. A find by the pass kind (`?kind=pass`, or the store's own reads) asks for both.
  test('a pass still stored as kind run is found by kind pass, beside one stored as pass', async () => {
    const coll = rh.db.collection(RECORDS_COLLECTION);
    await coll.insertOne({ urlKey: URL_KEY, id: 'row-old', v: 1, op: 'add', kind: 'run', at: '2026-11-30T10:00:00.000Z', by: 'review', state: 'open', links: {}, fields: { stage: 'review' }, lineage: 'row-old-root' });
    const found = await rh.get('/api/proxy/records?kind=pass', 'john');
    assert.equal(found.status, 200, JSON.stringify(found.body));
    const ids = found.body.records.map((r) => r.id).sort();
    assert.deepEqual(ids, ['row-impl', 'row-old']);
    assert.ok(found.body.records.every((r) => r.kind === 'pass'), 'each answers as kind pass');
    assert.deepEqual((await rh.store.find(URL_KEY, { kind: 'pass' })).map((r) => r.id).sort(), ['row-impl', 'row-old']);
  });
});
