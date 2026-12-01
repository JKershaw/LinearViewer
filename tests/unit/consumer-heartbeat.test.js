import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as heartbeat from '../../lib/consumer-heartbeat.js';
import { HEARTBEAT_FIELDS, parseHeartbeat, buildHeartbeatView, HEARTBEAT_STALE_FACTOR } from '../../lib/consumer-heartbeat.js';

// LIN-1952: the field set is pinned here AND in simple-dispatcher's builder
// test, so a rename on either side fails a test.
const FIELD_SET = [
  'schema', 'consumerKind', 'instanceId', 'sentAt', 'intervalMs',
  'uptimeSec', 'platform', 'version', 'lastPollOkAt', 'pollIntervalMs',
  'loadAvg1', 'loadAvg5', 'loadAvg15', 'cpuCount',
  'hostMemFreeBytes', 'hostMemTotalBytes',
  'activeSessionCount', 'heldSessionCount',
  'authStoppedWorkspaces',
  // LIN-4632: appended last, in this order (Simple Dispatcher's R2, LIN-4625, pins the same list).
  'runnerContractVersion', 'oldStepKeySessionCount', 'oldStepKeyOutboxCount'
];

const minimal = () => ({
  schema: 1,
  consumerKind: 'simple-dispatcher',
  instanceId: 'abc-123',
  sentAt: '2026-10-18T12:00:00.000Z',
  intervalMs: 60000
});

test('HEARTBEAT_FIELDS is the pinned, frozen field set', () => {
  assert.deepEqual([...HEARTBEAT_FIELDS], FIELD_SET);
  assert.ok(Object.isFrozen(HEARTBEAT_FIELDS));
});

test('parseHeartbeat accepts the minimal required body', () => {
  assert.deepEqual(parseHeartbeat(minimal()), minimal());
});

test('parseHeartbeat accepts every optional field', () => {
  const full = {
    ...minimal(), uptimeSec: 12.5, platform: 'darwin', version: 'abc1234',
    lastPollOkAt: '2026-10-18T11:59:58.000Z', pollIntervalMs: 5000,
    loadAvg1: 1.5, loadAvg5: 1, loadAvg15: 0.5, cpuCount: 8,
    hostMemFreeBytes: 1e9, hostMemTotalBytes: 16e9,
    activeSessionCount: 3, heldSessionCount: 0,
    authStoppedWorkspaces: ['acme', 'side.project_2'],
    runnerContractVersion: 2, oldStepKeySessionCount: 0, oldStepKeyOutboxCount: 4
  };
  assert.deepEqual(parseHeartbeat(full), full);
});

test('parseHeartbeat returns null for each missing or bad required field', () => {
  for (const key of ['schema', 'consumerKind', 'instanceId', 'sentAt', 'intervalMs']) {
    const body = minimal();
    delete body[key];
    assert.equal(parseHeartbeat(body), null, `missing ${key}`);
  }
  assert.equal(parseHeartbeat({ ...minimal(), schema: 2 }), null);
  assert.equal(parseHeartbeat({ ...minimal(), consumerKind: 'Bad Kind' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), consumerKind: 'x'.repeat(33) }), null);
  assert.equal(parseHeartbeat({ ...minimal(), instanceId: 'has space' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), instanceId: 'x'.repeat(65) }), null);
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: 'yesterday' }), null);
  // Date.parse tolerates free text around a date; the privacy allowlist must not (LIN-1952 close-out).
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: '/Users/jk/ 2020-01-01' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: 'john kershaw macbook 2020' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: '2026-10-18T12:00:00+01:00' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: '2026-10-18' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), sentAt: '2026-13-45T99:99:99Z' }), null);
  assert.equal(parseHeartbeat({ ...minimal(), intervalMs: 999 }), null);
  assert.equal(parseHeartbeat({ ...minimal(), intervalMs: 3600001 }), null);
  assert.equal(parseHeartbeat({ ...minimal(), intervalMs: 1500.5 }), null);
  assert.equal(parseHeartbeat({ ...minimal(), intervalMs: '60000' }), null);
});

test('parseHeartbeat accepts another consumerKind of the allowed shape', () => {
  assert.equal(parseHeartbeat({ ...minimal(), consumerKind: 'runner-kit' }).consumerKind, 'runner-kit');
});

test('parseHeartbeat drops unknown keys, including hostnames, paths and users', () => {
  const parsed = parseHeartbeat({ ...minimal(), hostname: 'laptop', cwd: '/Users/x', user: 'x', content: 'secret' });
  assert.deepEqual(parsed, minimal());
});

test('parseHeartbeat drops non-finite, negative, wrong-typed and over-long optional values', () => {
  const parsed = parseHeartbeat({
    ...minimal(),
    loadAvg1: NaN, loadAvg5: Infinity, loadAvg15: -1,
    cpuCount: 2.5, uptimeSec: '10', hostMemFreeBytes: null,
    platform: 'x'.repeat(17), version: 'v'.repeat(41),
    lastPollOkAt: 'not a date', activeSessionCount: 2
  });
  assert.deepEqual(parsed, { ...minimal(), activeSessionCount: 2 });
});

test('parseHeartbeat drops a lastPollOkAt that is not a strict ISO UTC timestamp', () => {
  for (const bad of ['john kershaw macbook 2020', '/Users/jk/ 2020-01-01', '2026-10-18T12:00:00+01:00']) {
    assert.deepEqual(parseHeartbeat({ ...minimal(), lastPollOkAt: bad }), minimal(), bad);
  }
  const good = '2026-10-18T12:00:00.000Z';
  assert.equal(parseHeartbeat({ ...minimal(), lastPollOkAt: good }).lastPollOkAt, good);
});

test('parseHeartbeat never throws on garbage', () => {
  const cyclic = {}; cyclic.self = cyclic;
  const throwing = { get schema() { throw new Error('boom'); } };
  for (const body of [null, undefined, 0, 'str', [], cyclic, throwing, Object.create(null), new Proxy({}, { get() { throw new Error('x'); }, ownKeys() { throw new Error('x'); } })]) {
    assert.doesNotThrow(() => parseHeartbeat(body));
    assert.equal(parseHeartbeat(body), null);
  }
});

test('buildHeartbeatView reports ageMs and stale at 3 x intervalMs', () => {
  const now = new Date('2026-10-18T12:10:00.000Z');
  const doc = (receivedAt) => ({
    consumerKind: 'simple-dispatcher', instanceId: 'a', receivedAt: new Date(receivedAt),
    clockSkewMs: 12, fields: { schema: 1, sentAt: 'x', intervalMs: 60000, loadAvg1: 1 }
  });
  const fresh = buildHeartbeatView(doc('2026-10-18T12:07:00.000Z'), now); // 180000 = exactly 3x
  assert.equal(fresh.ageMs, 180000);
  assert.equal(fresh.stale, false);
  assert.equal(HEARTBEAT_STALE_FACTOR, 3);
  const stale = buildHeartbeatView(doc('2026-10-18T12:06:59.000Z'), now);
  assert.equal(stale.ageMs, 181000);
  assert.equal(stale.stale, true);
  assert.deepEqual(Object.keys(stale).sort(), ['ageMs', 'clockSkewMs', 'consumerKind', 'fields', 'instanceId', 'receivedAt', 'stale']);
  assert.equal(stale.receivedAt, '2026-10-18T12:06:59.000Z');
});

// LIN-3618: Harbour's half of LIN-3695. Bounded array of workspace-name strings;
// one bad element (or too many) drops the whole field, the rest of the beat stays.
test('authStoppedWorkspaces is kept when valid, including empty and exactly 16 x 64 chars', () => {
  assert.deepEqual(parseHeartbeat({ ...minimal(), authStoppedWorkspaces: ['acme', 'b-2'] }).authStoppedWorkspaces, ['acme', 'b-2']);
  assert.deepEqual(parseHeartbeat({ ...minimal(), authStoppedWorkspaces: [] }).authStoppedWorkspaces, []);
  const max = Array.from({ length: 16 }, () => 'w'.repeat(64));
  assert.deepEqual(parseHeartbeat({ ...minimal(), authStoppedWorkspaces: max }).authStoppedWorkspaces, max);
});

test('authStoppedWorkspaces is dropped whole for any bad shape, keeping the rest of the beat', () => {
  const bad = [
    'acme',                                  // not an array
    { 0: 'acme' },                           // array-like object
    Array.from({ length: 17 }, () => 'w'),   // over 16 items
    ['ok', 'w'.repeat(65)],                  // element over 64 characters
    ['ok', 'a/b'],                           // slash
    ['ok', 'has space'],                     // space
    ['ok', ''],                              // empty string
    ['ok', 5],                               // non-string element
    ['ok', null],
    ['/Users/jk/project']                    // a path must not ride in
  ];
  for (const value of bad) {
    assert.deepEqual(parseHeartbeat({ ...minimal(), activeSessionCount: 1, authStoppedWorkspaces: value }), { ...minimal(), activeSessionCount: 1 }, JSON.stringify(value));
  }
});

test('a beat without authStoppedWorkspaces is unchanged, and the view returns it in fields', () => {
  assert.ok(!('authStoppedWorkspaces' in parseHeartbeat(minimal())));
  const fields = parseHeartbeat({ ...minimal(), authStoppedWorkspaces: ['acme'] });
  const view = buildHeartbeatView(
    { consumerKind: 'simple-dispatcher', instanceId: 'a', receivedAt: new Date('2026-10-18T12:00:00.000Z'), clockSkewMs: 0, fields },
    new Date('2026-10-18T12:00:30.000Z')
  );
  assert.deepEqual(view.fields.authStoppedWorkspaces, ['acme']);
});

// LIN-4632 (finding-712e7b85): HEARTBEAT_FIELDS is the published list (Simple Dispatcher and
// lib/runner-kit/contract.json pin it); the parser reads its own list. Both must name the same keys in
// the same order, so a field added to one only fails here instead of being silently dropped or undocumented.
test('HEARTBEAT_FIELDS is exactly the required keys plus the optional keys the parser accepts, in order', () => {
  const required = Object.keys(parseHeartbeat(minimal()));
  assert.ok(Array.isArray(heartbeat.OPTIONAL_FIELDS), 'lib/consumer-heartbeat.js exports OPTIONAL_FIELDS, the keys parseHeartbeat reads');
  assert.deepEqual([...HEARTBEAT_FIELDS], [...required, ...heartbeat.OPTIONAL_FIELDS]);
  assert.ok(Object.isFrozen(heartbeat.OPTIONAL_FIELDS));
});

// LIN-4632: the runner contract version (the top-level "version" of lib/runner-kit/contract.json, not
// the consumer's own software `version`) and the two old-step-key counts R4's gate (LIN-4627) reads.
const NEW_FIELDS = ['runnerContractVersion', 'oldStepKeySessionCount', 'oldStepKeyOutboxCount'];
const COUNTS = ['oldStepKeySessionCount', 'oldStepKeyOutboxCount'];

test('each new field is kept at a valid value', () => {
  assert.equal(parseHeartbeat({ ...minimal(), runnerContractVersion: 2 }).runnerContractVersion, 2);
  assert.equal(parseHeartbeat({ ...minimal(), runnerContractVersion: 1 }).runnerContractVersion, 1);
  for (const key of COUNTS) {
    assert.equal(parseHeartbeat({ ...minimal(), [key]: 7 })[key], 7, key);
    assert.equal(parseHeartbeat({ ...minimal(), [key]: Number.MAX_SAFE_INTEGER })[key], Number.MAX_SAFE_INTEGER, key);
  }
});

test('a count of 0 is kept: zero is a reading, the one R4 waits for', () => {
  for (const key of COUNTS) {
    const parsed = parseHeartbeat({ ...minimal(), [key]: 0 });
    assert.ok(key in parsed, `${key}: 0 is kept`);
    assert.equal(parsed[key], 0, key);
  }
});

test('a runner contract version of 0, a negative, a fraction, a string or null is dropped; the rest of the beat is kept', () => {
  for (const bad of [0, -1, -0, 1.5, '2', null, NaN, Infinity, true, [2], { version: 2 }, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(
      parseHeartbeat({ ...minimal(), activeSessionCount: 1, runnerContractVersion: bad }),
      { ...minimal(), activeSessionCount: 1 },
      `runnerContractVersion: ${String(bad)}`
    );
  }
});

test('a negative, fractional, non-numeric, null or unsafe count is dropped; the rest of the beat is kept', () => {
  for (const key of COUNTS) {
    for (const bad of [-1, 0.5, '0', null, NaN, Infinity, false, [], Number.MAX_SAFE_INTEGER + 1, 1e300]) {
      assert.deepEqual(
        parseHeartbeat({ ...minimal(), activeSessionCount: 1, [key]: bad }),
        { ...minimal(), activeSessionCount: 1 },
        `${key}: ${String(bad)}`
      );
    }
  }
});

test('an absent new field stays absent, never 0, in the parsed beat and in the view', () => {
  const parsed = parseHeartbeat({ ...minimal(), activeSessionCount: 1 });
  const view = buildHeartbeatView(
    { consumerKind: 'simple-dispatcher', instanceId: 'a', receivedAt: new Date('2026-10-18T12:00:00.000Z'), clockSkewMs: 0, fields: parsed },
    new Date('2026-10-18T12:00:30.000Z')
  );
  for (const key of NEW_FIELDS) {
    assert.ok(!(key in parsed), `${key} absent from the parsed beat`);
    assert.ok(!(key in view.fields), `${key} absent from the view`);
  }
  // Sent ones reach the view as sent, zero included.
  const sent = parseHeartbeat({ ...minimal(), runnerContractVersion: 2, oldStepKeySessionCount: 0, oldStepKeyOutboxCount: 3 });
  const sentView = buildHeartbeatView(
    { consumerKind: 'simple-dispatcher', instanceId: 'a', receivedAt: new Date('2026-10-18T12:00:00.000Z'), clockSkewMs: 0, fields: sent },
    new Date('2026-10-18T12:00:30.000Z')
  );
  assert.equal(sentView.fields.runnerContractVersion, 2);
  assert.equal(sentView.fields.oldStepKeySessionCount, 0);
  assert.equal(sentView.fields.oldStepKeyOutboxCount, 3);
});
