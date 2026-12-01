// LIN-4624 (R1 of LIN-4617), beat 3: the records layer's names. A pass record (kind `run` before) is stored under its
// stored kind during the window (`run`, so a rollback still reads it) and answers as `pass`; a record's pass (`run`
// before) and a pass's step (`lineage` before) are written under both names and answered under both; `?kind=run` is
// accepted as `pass` and counted. A record stored before R1 (only the old names) still reads, under both names.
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
  test('is stored under the stored kind (run) with its step under both names, and answers as kind pass under both names', async () => {
    const [stored] = await rawVersions('row-impl');
    assert.equal(stored.kind, 'run', 'stored under the kind every build reads');
    assert.equal(stored.step, 'row-root');
    assert.equal(stored.lineage, 'row-root');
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

  test('a record filed under the pass stores and answers the pass under both names', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', { kind: 'finding', to: 'project', says: 'The footer is off by one.', pass: 'row-impl' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const [stored] = await rawVersions(made.body.id);
    assert.equal(stored.pass, 'row-impl');
    assert.equal(stored.run, 'row-impl');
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
});
