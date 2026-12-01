// LIN-4624 (R1 of LIN-4617): the one inbound-names table and the stored-name alias helpers (lib/wire-names.js).
// Every input that can still carry an old name accepts both, refuses both-with-different-values (400, naming both),
// behaves as before with neither, and counts each old-name use by input id (the evidence R4's gate reads).
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  INBOUND_NAMES, WIRE_INPUTS, WIRE_NAME_CONFLICT, acceptWireNames,
  passIdOf, reportsToOf, runIdOf, setOldNameRecorder, stepIdOf
} from '../../lib/wire-names.js';
import { oldNameUses, resetOldNameUses } from './helpers/old-name-uses.js';
import { stepIdOf as stepStateStepIdOf, runIdOf as stepStateRunIdOf } from '../../lib/step-state.js';

const usesOf = (input, oldName) => oldNameUses().inputs.find(u => u.input === input && u.oldName === oldName);

describe('the inbound-names table (LIN-4624)', () => {
  test('holds every input of the plan\'s R1 table, with its old and new name', () => {
    const rows = INBOUND_NAMES.map(r => `${r.input} ${r.oldName}->${r.newName}`);
    assert.deepStrictEqual(rows, [
      'runner-feedback rootItemId->stepId',
      'dispatch-feedback rootItemId->stepId',
      'proxy-dispatch sessionId->reportsTo',
      'dispatch sessionId->reportsTo',
      'recommend-and-dispatch sessionId->reportsTo',
      'autopilot-kickoff sessionId->reportsTo',
      'flight-companion-approve-follow-up sessionId->runId',
      'records-write run->pass',
      'records-revise run->pass',
      'records-end run->pass',
      'records-link run->pass',
      'history-filter sessionId->reportsTo',
      'history-filter sessionGroupId->runId',
      'history-filter rootItemId->stepId'
    ]);
  });

  test('every row names a known input, and no input renames one old name twice', () => {
    const ids = new Set(Object.values(WIRE_INPUTS));
    const seen = new Set();
    for (const r of INBOUND_NAMES) {
      assert.ok(ids.has(r.input), r.input);
      const key = `${r.input} ${r.oldName}`;
      assert.ok(!seen.has(key), `duplicate row ${key}`);
      seen.add(key);
    }
    for (const id of ids) assert.ok(INBOUND_NAMES.some(r => r.input === id), `input ${id} has no row`);
  });

  test('the table cannot be changed at run time', () => {
    assert.ok(Object.isFrozen(INBOUND_NAMES));
    assert.ok(INBOUND_NAMES.every(Object.isFrozen));
  });
});

describe('acceptWireNames (LIN-4624)', () => {
  beforeEach(() => resetOldNameUses());

  // One case per table row: old name and new name give the same body, so the input stores and answers the same.
  for (const r of INBOUND_NAMES) {
    test(`${r.input}: "${r.oldName}" and "${r.newName}" give the same body`, () => {
      const viaOld = acceptWireNames(r.input, { other: 1, [r.oldName]: 'id-1' });
      const viaNew = acceptWireNames(r.input, { other: 1, [r.newName]: 'id-1' });
      assert.deepStrictEqual(viaOld, { value: { other: 1, [r.newName]: 'id-1' } });
      assert.deepStrictEqual(viaNew, viaOld);
    });

    test(`${r.input}: "${r.oldName}" and "${r.newName}" with different values are refused, naming both`, () => {
      const out = acceptWireNames(r.input, { [r.oldName]: 'id-1', [r.newName]: 'id-2' });
      assert.strictEqual(out.status, 400);
      assert.strictEqual(out.code, WIRE_NAME_CONFLICT);
      assert.deepStrictEqual(out.names, [r.oldName, r.newName]);
      assert.ok(out.error.includes(`"${r.oldName}"`) && out.error.includes(`"${r.newName}"`), out.error);
      assert.strictEqual(out.value, undefined);
    });
  }

  test('both names with the same value are accepted: the old one is dropped and its use counted', () => {
    const out = acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { sessionId: 'a', reportsTo: 'a', issueIdentifier: 'LIN-1' });
    assert.deepStrictEqual(out, { value: { reportsTo: 'a', issueIdentifier: 'LIN-1' } });
    assert.strictEqual(usesOf(WIRE_INPUTS.PROXY_DISPATCH, 'sessionId').count, 1);
  });

  test('equal object values (a filter like {$in: [...]}) are the same value; different ones conflict', () => {
    const same = acceptWireNames(WIRE_INPUTS.HISTORY_FILTER, { rootItemId: { $in: ['a', 'b'] }, stepId: { $in: ['a', 'b'] } });
    assert.deepStrictEqual(same, { value: { stepId: { $in: ['a', 'b'] } } });
    const differ = acceptWireNames(WIRE_INPUTS.HISTORY_FILTER, { rootItemId: { $in: ['a'] }, stepId: { $in: ['b'] } });
    assert.strictEqual(differ.code, WIRE_NAME_CONFLICT);
  });

  test('neither name: the very same body comes back, nothing counted', () => {
    const body = { issueIdentifier: 'LIN-1', prompt: 'x' };
    const out = acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, body);
    assert.strictEqual(out.value, body);
    assert.ok(oldNameUses().inputs.every(u => u.count === 0));
  });

  test('a name whose value is undefined is absent; null is a value', () => {
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { run: undefined, pass: 'p' }), { value: { run: undefined, pass: 'p' } });
    assert.strictEqual(usesOf(WIRE_INPUTS.RECORDS_WRITE, 'run').count, 0);
    // `"run": null` today reaches writerOf as a named-but-empty run; it keeps that meaning under the new name.
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { run: null }), { value: { pass: null } });
    assert.strictEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { run: null, pass: 'p' }).code, WIRE_NAME_CONFLICT);
  });

  test('the body passed in is never changed', () => {
    const body = { sessionId: 's', sessionGroupId: 'g' };
    const out = acceptWireNames(WIRE_INPUTS.HISTORY_FILTER, body);
    assert.deepStrictEqual(body, { sessionId: 's', sessionGroupId: 'g' });
    assert.deepStrictEqual(out.value, { reportsTo: 's', runId: 'g' });
  });

  test('an input with several rows renames each, and one conflict refuses the whole body', () => {
    const out = acceptWireNames(WIRE_INPUTS.HISTORY_FILTER, { sessionId: 's', stepId: 'x', rootItemId: 'y' });
    assert.strictEqual(out.code, WIRE_NAME_CONFLICT);
    assert.deepStrictEqual(out.names, ['rootItemId', 'stepId']);
    assert.strictEqual(usesOf(WIRE_INPUTS.HISTORY_FILTER, 'sessionId').count, 0, 'a refused body counts nothing');
  });

  test('only the input\'s own rows apply: a records body keeps a sessionId, a dispatch body keeps a run', () => {
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.RECORDS_WRITE, { sessionId: 's' }), { value: { sessionId: 's' } });
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { run: 'r' }), { value: { run: 'r' } });
  });

  test('a missing or non-object body comes back as it is', () => {
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.DISPATCH, undefined), { value: undefined });
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.DISPATCH, null), { value: null });
    assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.DISPATCH, 'text'), { value: 'text' });
  });

  test('an unknown input id throws: a caller cannot skip the table by misnaming itself', () => {
    assert.throws(() => acceptWireNames('no-such-input', {}), /unknown input "no-such-input"/);
  });
});

describe('old-name use, counted per input (LIN-4624)', () => {
  beforeEach(() => resetOldNameUses());

  test('each old-name use counts against its own input and old name only', () => {
    acceptWireNames(WIRE_INPUTS.RUNNER_FEEDBACK, { message: 'm', rootItemId: 'r' });
    acceptWireNames(WIRE_INPUTS.RUNNER_FEEDBACK, { message: 'm', rootItemId: 'r' });
    acceptWireNames(WIRE_INPUTS.DISPATCH_FEEDBACK, { message: 'm', rootItemId: 'r' });
    acceptWireNames(WIRE_INPUTS.RUNNER_FEEDBACK, { message: 'm', stepId: 'r' });
    acceptWireNames(WIRE_INPUTS.HISTORY_FILTER, { sessionGroupId: 'g' });
    assert.strictEqual(usesOf(WIRE_INPUTS.RUNNER_FEEDBACK, 'rootItemId').count, 2);
    assert.strictEqual(usesOf(WIRE_INPUTS.DISPATCH_FEEDBACK, 'rootItemId').count, 1);
    assert.strictEqual(usesOf(WIRE_INPUTS.HISTORY_FILTER, 'sessionGroupId').count, 1);
    assert.strictEqual(usesOf(WIRE_INPUTS.HISTORY_FILTER, 'rootItemId').count, 0);
    assert.ok(usesOf(WIRE_INPUTS.RUNNER_FEEDBACK, 'rootItemId').lastAt);
  });

  test('every row reads, used or not; each use reaches the installed recorder once', () => {
    const before = oldNameUses();
    assert.strictEqual(before.inputs.length, INBOUND_NAMES.length);
    assert.ok(before.inputs.every(u => u.count === 0 && u.lastAt === null));
    acceptWireNames(WIRE_INPUTS.AUTOPILOT_KICKOFF, { sessionId: 's' });
    assert.strictEqual(usesOf(WIRE_INPUTS.AUTOPILOT_KICKOFF, 'sessionId').count, 1);
  });

  test('with no recorder installed a use is accepted and counted nowhere (lib/wire-names.js keeps no count of its own)', () => {
    const was = setOldNameRecorder(null);
    try {
      assert.deepStrictEqual(acceptWireNames(WIRE_INPUTS.AUTOPILOT_KICKOFF, { sessionId: 's' }).value, { reportsTo: 's' });
    } finally {
      setOldNameRecorder(was);
    }
    assert.strictEqual(usesOf(WIRE_INPUTS.AUTOPILOT_KICKOFF, 'sessionId').count, 0);
  });

  test('a conflict refusal counts nothing', () => {
    acceptWireNames(WIRE_INPUTS.PROXY_DISPATCH, { sessionId: 'a', reportsTo: 'b' });
    assert.strictEqual(usesOf(WIRE_INPUTS.PROXY_DISPATCH, 'sessionId').count, 0);
  });
});

// The helpers read the STORED key first (STORED_KEYS), else the other name (lib/wire-names.js `storedFirst`). During R1's
// window the stored key was the old name; since R3 (LIN-4626) it is the new one, the only name written, so on a document
// the migration's unset phase has not reached yet the old copy may be stale and the new one wins.
describe('the alias helpers read both stored names, the stored (new, since R3) key first (LIN-4624, LIN-4626)', () => {
  const cases = [
    ['stepIdOf', stepIdOf, 'stepId', 'rootItemId'],
    ['reportsToOf', reportsToOf, 'reportsTo', 'sessionId'],
    ['runIdOf', runIdOf, 'runId', 'sessionGroupId'],
    ['passIdOf', passIdOf, 'passId', 'runRecordId']
  ];
  for (const [name, of, newName, oldName] of cases) {
    test(`${name}: "${newName}" (the stored key since R3), else "${oldName}", else null`, () => {
      assert.strictEqual(of({ [newName]: 'new' }), 'new', 'a migrated document reads by the new name');
      assert.strictEqual(of({ [oldName]: 'old' }), 'old', 'a document from before R1 reads by the old name');
      assert.strictEqual(of({ [newName]: 'fresh', [oldName]: 'stale' }), 'fresh', 'the stored (new) name wins over a stale old copy');
      assert.strictEqual(of({ [newName]: 'new', [oldName]: null }), 'new');
      assert.strictEqual(of({ [newName]: null, [oldName]: 'old' }), 'old', 'the old name is read when the new one is absent');
      assert.strictEqual(of({}), null);
      assert.strictEqual(of(null), null);
      assert.strictEqual(of(undefined), null);
    });
  }

  test('a credential minted before R1 (carrying runRecordId) still names its pass', () => {
    assert.strictEqual(passIdOf({ origin: 'dispatch', runRecordId: 'run-1234abcd' }), 'run-1234abcd');
  });

  test('step-state\'s stepIdOf and runIdOf are these helpers, not copies', () => {
    assert.strictEqual(stepStateStepIdOf, stepIdOf);
    assert.strictEqual(stepStateRunIdOf, runIdOf);
  });
});
