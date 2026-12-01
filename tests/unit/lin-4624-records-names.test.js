// LIN-4624 (R1 of LIN-4617), beat 3: the records layer's names. A pass record (kind `run` before) is kind `pass`; a
// record's pass (`run` before) is `pass` and a pass's step (`lineage` before) is `step`. LIN-4626 (R3) moved what is
// stored to the new names; LIN-4627 (R4) moved what is answered: the new names only. The window's cases (an old kind
// found, a record stored before R1 read under both names) went with the window; `?kind=run` and `"run"` are refused 422
// (tests/unit/lin-4627-retired-wire-names.test.js).
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { RECORDS_COLLECTION } from '../../lib/records-store.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';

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
  rh = await createRecordsRouteHarness({ harness, urlKey: URL_KEY, tickets: new Map(), people: [{ accountId: 'acc-john', name: 'John' }], authenticate: credential, readTicket: async () => null });
  tokens = { impl: { origin: 'dispatch', passId: 'row-impl', writes: 'implementation' }, john: { origin: 'person', createdBy: 'acc-john' } };
  await rh.store.openRun(URL_KEY, { id: 'row-impl', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
});
afterEach(async () => { if (rh) await rh.close(); rh = null; });

const rawVersions = (id) => rh.db.collection(RECORDS_COLLECTION).find({ urlKey: URL_KEY, id }).toArray();

describe('LIN-4624/LIN-4627: a pass record, stored and answered under the new names', () => {
  test('is stored as kind pass with its step under the new name only (R3), and answers so, without the old name (R4)', async () => {
    const [stored] = await rawVersions('row-impl');
    assert.equal(stored.kind, 'pass', 'stored under the new kind since R3');
    assert.equal(stored.step, 'row-root');
    assert.ok(!('lineage' in stored), 'the old name is not stored since R3');
    const view = await rh.get('/api/proxy/records/row-impl', 'john');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    const rec = view.body.record ?? view.body;
    assert.equal(rec.kind, 'pass');
    assert.equal(rec.step, 'row-root');
    assert.ok(!('lineage' in rec), 'not answered under the old name');
  });

  test('a record filed under the pass stores it under the new name only (R3) and answers it so (R4)', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', { kind: 'finding', to: 'project', says: 'The footer is off by one.', pass: 'row-impl' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const [stored] = await rawVersions(made.body.id);
    assert.equal(stored.pass, 'row-impl');
    assert.ok(!('run' in stored), 'the old name is not stored since R3');
    assert.equal(made.body.pass ?? made.body.record?.pass, 'row-impl');
    assert.ok(!('run' in made.body) && !('run' in (made.body.record ?? {})), 'not answered under the old name');
  });
});
