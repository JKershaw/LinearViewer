// LIN-4624 (R1 of LIN-4617), finding-77aacab4: the old-name counts are durable and readable.
//
// R4's gate (LIN-4627) is "every R1 input read zero old-name uses for 7 days". A count kept only in process memory
// resets on each deploy and cannot be reached, so it is no evidence. These tests drive the real chain:
// acceptWireNames / acceptWireValue -> the recorder server.js installs -> the wire-name-uses store (MangoDB on disk)
// -> GET /api/proxy/wire-names. They show a count survives a new client (a new process) over the same database, that
// two store instances count into one document, that the read lists every INBOUND_NAMES and INBOUND_VALUES row with
// zero for an unused one, and that a recorder fault never reaches the request.
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import {
  INBOUND_NAMES, INBOUND_VALUES, WIRE_INPUTS, acceptWireNames, acceptWireValue, oldNameUseKey, setOldNameRecorder
} from '../../lib/wire-names.js';
import { WIRE_NAME_USES_COLLECTION, COUNTING_SINCE_ID, createWireNameUsesStore } from '../../lib/wire-name-uses-store.js';
import { buildApp, call } from './lib/proxy-fake-deps.js';

const T0 = new Date('2026-12-01T10:00:00.000Z');
const T1 = new Date('2026-12-02T10:00:00.000Z');

async function open(dir) {
  const client = new MangoClient(dir);
  await client.connect();
  return { client, collection: client.db('t').collection(WIRE_NAME_USES_COLLECTION) };
}

const rowOf = (view, input, oldName) => view.inputs.find((r) => r.input === input && r.oldName === oldName);

describe('the wire-name-uses store (durable old-name counts)', () => {
  let dir;
  let restore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wire-name-uses-'));
    restore = setOldNameRecorder(null);
  });
  afterEach(() => {
    setOldNameRecorder(restore);
    rmSync(dir, { recursive: true, force: true });
  });

  test('a count written through acceptWireNames survives a new client over the same database', async () => {
    const first = await open(dir);
    const store = createWireNameUsesStore(first.collection, { now: () => T0 });
    await store.start();
    const pending = [];
    setOldNameRecorder((use) => { const p = store.record(use); pending.push(p); return p; });

    assert.deepEqual(acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { sessionId: 'auto-1' }).value, { reportsTo: 'auto-1' });
    acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { sessionId: 'auto-1' });
    acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { reportsTo: 'auto-1' }); // the new name is not counted
    assert.equal(acceptWireValue('records-find', 'kind', 'run'), 'pass');
    await Promise.all(pending);
    await first.client.close();

    // A new process: a fresh client and store over the same files, nothing in memory carried over.
    const second = await open(dir);
    const later = createWireNameUsesStore(second.collection, { now: () => T1 });
    await later.start(); // a second boot leaves the first counting-since date
    const view = await later.read();
    assert.equal(view.countingSince, T0.toISOString());
    const row = rowOf(view, 'proxy-dispatch', 'sessionId');
    assert.deepEqual(row, {
      input: 'proxy-dispatch', oldName: 'sessionId', newName: 'reportsTo',
      count: 2, firstAt: T0.toISOString(), lastAt: T0.toISOString(), quietSince: T0.toISOString()
    });
    const kind = view.values.find((v) => v.input === 'records-find');
    assert.equal(kind.count, 1);
    await second.client.close();
  });

  test('the read lists every INBOUND_NAMES and INBOUND_VALUES row, zero for an unused one', async () => {
    const { client, collection } = await open(dir);
    const store = createWireNameUsesStore(collection, { now: () => T0 });
    await store.start();
    const view = await store.read();
    assert.deepEqual(view.inputs.map((r) => [r.input, r.oldName, r.newName]), INBOUND_NAMES.map((r) => [r.input, r.oldName, r.newName]));
    assert.deepEqual(view.values.map((r) => [r.input, r.field, r.oldValue]), INBOUND_VALUES.map((r) => [r.input, r.field, r.oldValue]));
    for (const r of [...view.inputs, ...view.values]) {
      assert.equal(r.count, 0);
      assert.equal(r.lastAt, null);
      assert.equal(r.quietSince, T0.toISOString(), 'an unused row has been quiet since counting began');
    }
    await client.close();
  });

  test('before counting starts the read says so: no countingSince, so no row is quiet yet', async () => {
    const { client, collection } = await open(dir);
    const view = await createWireNameUsesStore(collection).read();
    assert.equal(view.countingSince, null);
    assert.ok(view.inputs.every((r) => r.count === 0 && r.quietSince === null));
    await client.close();
  });

  test('two store instances (two app instances) count into one document', async () => {
    const { client, collection } = await open(dir);
    const a = createWireNameUsesStore(collection, { now: () => T0 });
    const b = createWireNameUsesStore(collection, { now: () => T1 });
    const use = { key: oldNameUseKey({ input: 'runner-feedback', oldName: 'rootItemId' }), input: 'runner-feedback', oldName: 'rootItemId', newName: 'stepId' };
    await Promise.all([a.record(use), b.record(use), a.record(use)]);
    const row = rowOf(await a.read(), 'runner-feedback', 'rootItemId');
    assert.equal(row.count, 3);
    assert.equal(row.firstAt, T0.toISOString());
    await client.close();
  });

  test('a use never overwrites the counting-since document', async () => {
    const { client, collection } = await open(dir);
    const store = createWireNameUsesStore(collection, { now: () => T0 });
    await store.start();
    await store.record({ key: COUNTING_SINCE_ID, input: 'x', oldName: 'y', newName: 'z' });
    const doc = await collection.findOne({ _id: COUNTING_SINCE_ID });
    assert.equal(doc.count, undefined);
    await client.close();
  });

  test('a recorder that throws or rejects never reaches the request; the in-memory answer is unchanged', async () => {
    const warn = console.warn;
    const warned = [];
    console.warn = (m) => warned.push(m);
    try {
      setOldNameRecorder(() => { throw new Error('db down'); });
      assert.deepEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { run: 'r1' }).value, { pass: 'r1' });
      setOldNameRecorder(async () => { throw new Error('db down later'); });
      assert.deepEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { run: 'r1' }).value, { pass: 'r1' });
      await new Promise((r) => setImmediate(r));
      assert.equal(warned.length, 2);
      assert.match(warned[0], /records-write:run not recorded: db down/);
    } finally {
      console.warn = warn;
    }
  });
});

describe('GET /api/proxy/wire-names', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wire-name-uses-route-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('answers the durable counts from the store, every row listed', async () => {
    const { client, collection } = await open(dir);
    const store = createWireNameUsesStore(collection, { now: () => T0 });
    await store.start();
    await store.record({ key: oldNameUseKey({ input: 'proxy-dispatch', oldName: 'sessionId' }), input: 'proxy-dispatch', oldName: 'sessionId', newName: 'reportsTo' });
    const { status, body } = await call(buildApp({ wireNameUsesStore: store }), 'GET', '/api/proxy/wire-names');
    assert.equal(status, 200);
    assert.equal(body.countingSince, T0.toISOString());
    assert.equal(body.inputs.length, INBOUND_NAMES.length);
    assert.equal(body.values.length, INBOUND_VALUES.length);
    assert.equal(rowOf(body, 'proxy-dispatch', 'sessionId').count, 1);
    assert.equal(rowOf(body, 'runner-feedback', 'rootItemId').count, 0);
    await client.close();
  });

  test('an unwired store is a 500, never a zero that would pass the gate', async () => {
    const error = console.error;
    console.error = () => {};
    try {
      const { status, body } = await call(buildApp({ wireNameUsesStore: null }), 'GET', '/api/proxy/wire-names');
      assert.equal(status, 500);
      assert.equal(body.inputs, undefined);
    } finally {
      console.error = error;
    }
  });
});
