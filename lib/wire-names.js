/**
 * The wire names, old and new (LIN-4624, R1 of LIN-4617). The vocabulary is docs/architecture/runs-and-steps.md:
 * `rootItemId` is now `stepId`, a row's `sessionId` is now `reportsTo`, `sessionGroupId` is now `runId`, and the records
 * layer's run (kind `run`, the `"run"` field, `runRecordId`) is now a pass (`pass`, `"pass"`, `passId`).
 *
 * Two halves, both for the compatibility window: everything sent or stored under an old name before the deploy keeps
 * working until R4 retires the old names.
 *
 *   Inbound.  `INBOUND_NAMES` is the one table of request inputs that can still carry an old name: {input, oldName,
 *             newName}. `acceptWireNames(input, body)` is the one function every such input calls first, before it
 *             reads the body or query. It returns a copy with the new name set (and the old one gone, so nothing
 *             downstream can read it), refuses a body that carries both names with different values (400, naming
 *             both), and counts each old-name use by input id. Those counts are the evidence R4's gate reads:
 *             R4 lands only when every input has read zero old-name uses for a session's life (7 days). The
 *             count that gate reads is durable (lib/wire-name-uses-store.js, `GET /api/proxy/wire-names`): each
 *             use goes to the recorder server.js installs (`setOldNameRecorder`), so a deploy does not reset it.
 *   Stored.   `stepIdOf`, `reportsToOf`, `runIdOf`, `passIdOf` (and `stepValueOf`, `recordStepOf`, `recordPassOf`) read
 *             a stored row, record or proxy token under either name, the stored key (STORED_KEYS) first. Since R3
 *             (LIN-4626) the stored keys are the new names: Harbour writes only them, and answers carry both names
 *             (`withOldNames`, `withBothNames`) until R4. R3's migration (lib/stored-key-migration.js) backfilled the
 *             new keys before this flip and removes the old ones after it.
 *
 * Who sends each input is why it is here: Simple Dispatcher posts feedback with `rootItemId` until R2 ships, and a
 * running agent holds a prompt naming `sessionId` and `"run"` for as long as its session lives (`REAP_INACTIVITY_MS`,
 * 7 days, lib/run-liveness.js). The dispatch routes accept unknown keys, so an input that only read `reportsTo` would
 * store a worker with no reports-to edge with a 201: its supervisor never wakes, and `RUN_STOPPED` and the `maxTasks`
 * budget are not checked. Hence one table, no input re-implementing it, and a census that fails a route reading an old
 * name itself.
 *
 * The conflict refusal on the feedback inputs is a deliberate, tested exception to LIN-1297's tolerance there (an
 * invalid `rootItemId` is still dropped silently): two names for one id with two values is not an invalid value, it is
 * a sender that does not know which step it is reporting for, and guessing posts under the wrong step.
 *
 * This module imports nothing, so any layer may call it.
 */

/** The input ids: one per route (or reader) that accepts an old name. Counts are kept per id. */
export const WIRE_INPUTS = Object.freeze({
  RUNNER_FEEDBACK: 'runner-feedback',
  DISPATCH_FEEDBACK: 'dispatch-feedback',
  PROXY_DISPATCH: 'proxy-dispatch',
  DISPATCH: 'dispatch',
  RECOMMEND_AND_DISPATCH: 'recommend-and-dispatch',
  AUTOPILOT_KICKOFF: 'autopilot-kickoff',
  FLIGHT_COMPANION_FOLLOW_UP: 'flight-companion-approve-follow-up',
  RECORDS_WRITE: 'records-write',
  RECORDS_REVISE: 'records-revise',
  RECORDS_END: 'records-end',
  RECORDS_LINK: 'records-link',
  HISTORY_FILTER: 'history-filter'
});

const I = WIRE_INPUTS;
const row = (input, oldName, newName, where, sentBy) => Object.freeze({ input, oldName, newName, where, sentBy });

/**
 * The inbound-names table. One row per (input, old name); an input with several renamed names has several rows.
 * `where` and `sentBy` say what the row is for; only `input`, `oldName` and `newName` are read.
 *
 * The Flight Companion's `sessionId` names the session page's entity, which P3 renamed a run (`/run/:id`,
 * `getRunsForWorkspace`), so its new name is `runId`, not the row field's `reportsTo`.
 */
export const INBOUND_NAMES = Object.freeze([
  row(I.RUNNER_FEEDBACK, 'rootItemId', 'stepId', 'POST /api/proxy/runner/feedback/:id', 'Simple Dispatcher'),
  row(I.DISPATCH_FEEDBACK, 'rootItemId', 'stepId', 'POST /api/dispatch/feedback/:itemId', 'Simple Dispatcher'),
  row(I.PROXY_DISPATCH, 'sessionId', 'reportsTo', 'POST /api/proxy/dispatch', 'every autopilot worker fan-out'),
  row(I.DISPATCH, 'sessionId', 'reportsTo', 'POST /workspace/:urlKey/api/dispatch', 'the Dispatch page and session-authed callers'),
  row(I.RECOMMEND_AND_DISPATCH, 'sessionId', 'reportsTo', 'POST /api/proxy/recommend-and-dispatch', 'autopilots'),
  row(I.AUTOPILOT_KICKOFF, 'sessionId', 'reportsTo', 'POST /api/proxy/autopilot/kickoff', 'a coordinator dispatching a child autopilot'),
  row(I.FLIGHT_COMPANION_FOLLOW_UP, 'sessionId', 'runId', 'POST /workspace/:urlKey/api/flight-companion/approve-follow-up', 'the Flight Companion page (a proposal kept in the browser survives a reload)'),
  row(I.RECORDS_WRITE, 'run', 'pass', 'POST /api/proxy/records', 'every agent, on every record'),
  row(I.RECORDS_REVISE, 'run', 'pass', 'POST /api/proxy/records/:id/revise', 'every agent'),
  row(I.RECORDS_END, 'run', 'pass', 'POST /api/proxy/records/:id/end', 'every agent'),
  row(I.RECORDS_LINK, 'run', 'pass', 'POST /api/proxy/records/:id/link', 'every agent'),
  row(I.HISTORY_FILTER, 'sessionId', 'reportsTo', 'dispatch store list and history reads (lib/dispatch-store.js)', 'in-process callers'),
  row(I.HISTORY_FILTER, 'sessionGroupId', 'runId', 'dispatch store list and history reads (lib/dispatch-store.js)', 'in-process callers'),
  row(I.HISTORY_FILTER, 'rootItemId', 'stepId', 'dispatch store list and history reads (lib/dispatch-store.js)', 'in-process callers')
]);

const ROWS_BY_INPUT = (() => {
  const byInput = new Map();
  for (const r of INBOUND_NAMES) byInput.set(r.input, [...(byInput.get(r.input) || []), r]);
  return byInput;
})();

/**
 * The inbound VALUE aliases: an input whose field may carry an old value (`GET /api/proxy/records?kind=run`, the pass
 * kind's old name). `acceptWireValue` maps the value and counts the use, beside the name counts.
 */
export const INBOUND_VALUES = Object.freeze([
  Object.freeze({ input: 'records-find', field: 'kind', oldValue: 'run', newValue: 'pass', where: 'GET /api/proxy/records?kind=', sentBy: 'every agent' }),
  Object.freeze({ input: 'records-write', field: 'kind', oldValue: 'run', newValue: 'pass', where: 'POST /api/proxy/records', sentBy: 'every agent' })
]);

/** The refusal's code, for routes and tests to match on. */
export const WIRE_NAME_CONFLICT = 'WIRE_NAME_CONFLICT';

/** The refusal's text: it names both names, so the sender knows which to drop. */
export const wireNameConflictMessage = (oldName, newName) =>
  `"${oldName}" and "${newName}" are two names for one field and were sent with different values: send only "${newName}" ("${oldName}" is its old name)`;

const present = (body, name) => Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined;

/** Two values are the same value: equal primitives, or equal JSON for anything else (a filter's `{$in: [...]}`). */
function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// ─── Old-name use, per input ──────────────────────────────────────────────────────────────────────────────────

/**
 * The one key an old-name use is counted under (the durable store's document id): `<input>:<oldName>` for a name row,
 * `<input>:<field>=<oldValue>` for a value row.
 * @param {{input: string, oldName?: string, field?: string, oldValue?: string}} r
 */
export const oldNameUseKey = (r) => (r.oldValue !== undefined ? `${r.input}:${r.field}=${r.oldValue}` : `${r.input}:${r.oldName}`);

let recorder = null;

/**
 * Installs the recorder every old-name use is sent to (server.js passes the wire-name-uses store's
 * `record`, lib/wire-name-uses-store.js). This module imports nothing, so the store is handed in rather than imported.
 * The recorder is called after the input has been accepted and may return a promise; a fault (thrown or rejected) is
 * logged and never reaches the request. `null` removes it. Returns the recorder it replaced, so a test can restore it.
 * This module keeps no count of its own: the recorder is the one count. A unit test, with no server.js, installs an
 * in-memory one (tests/unit/helpers/old-name-uses.js).
 * @param {((use: Object) => (void|Promise<void>))|null} fn
 */
export function setOldNameRecorder(fn) {
  const was = recorder;
  recorder = typeof fn === 'function' ? fn : null;
  return was;
}

function countOldName(r) {
  if (!recorder) return;
  const key = oldNameUseKey(r);
  const use = r.oldValue !== undefined
    ? { key, input: r.input, field: r.field, oldValue: r.oldValue, newValue: r.newValue }
    : { key, input: r.input, oldName: r.oldName, newName: r.newName };
  const fail = (err) => console.warn(`wire-names: old-name use ${key} not recorded: ${err?.message ?? err}`);
  try {
    const p = recorder(use);
    if (p && typeof p.then === 'function') p.then(undefined, fail);
  } catch (err) {
    fail(err);
  }
}

/**
 * An inbound value in the new vocabulary: an old value (INBOUND_VALUES) comes back as its new one, and the use is
 * counted. Any other value comes back as it is.
 * @param {string} input
 * @param {string} field
 * @param {*} value
 */
export function acceptWireValue(input, field, value) {
  const r = INBOUND_VALUES.find((x) => x.input === input && x.field === field && x.oldValue === value);
  if (!r) return value;
  countOldName(r);
  return r.newValue;
}

// ─── The one inbound function ─────────────────────────────────────────────────────────────────────────────────

/**
 * Brings a request body (or query) to the new names for one input. Call it first, before anything reads the body.
 *
 * For each of the input's rows: only the old name present, its value moves to the new name and the use is counted;
 * only the new name, nothing changes; both with the same value, the old one is dropped and the use is counted; both
 * with different values, the request is refused; neither, nothing changes (the input behaves as it did). A name
 * whose value is `undefined` is absent; `null` is a value. The body passed in is never changed.
 *
 * @param {string} input one of WIRE_INPUTS
 * @param {Object|null|undefined} body `req.body` or `req.query`; anything not an object is returned as it is
 * @returns {{value: Object}|{error: string, status: 400, code: string, names: [string, string]}}
 */
export function acceptWireNames(input, body) {
  const rows = ROWS_BY_INPUT.get(input);
  if (!rows) throw new Error(`wire-names: unknown input "${input}"`);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { value: body };

  for (const r of rows) {
    if (present(body, r.oldName) && present(body, r.newName) && !sameValue(body[r.oldName], body[r.newName])) {
      return { error: wireNameConflictMessage(r.oldName, r.newName), status: 400, code: WIRE_NAME_CONFLICT, names: [r.oldName, r.newName] };
    }
  }

  let value = body;
  for (const r of rows) {
    if (!present(body, r.oldName)) continue;
    if (value === body) value = { ...body };
    if (!present(body, r.newName)) value[r.newName] = body[r.oldName];
    delete value[r.oldName];
    countOldName(r);
  }
  return { value };
}

// ─── Stored names, and the old names answers carry until R4 ───────────────────────────────────────────────────

/**
 * Each new name and the old name it carried before LIN-4624. Answers carry the old name beside the new until R4
 * (`withOldNames`): an agent or Simple Dispatcher reading `sessionId` or `rootItemId` off a response keeps working. The
 * readers fall back to it (`stepIdOf` and the rest), so a document R3's migration has not reached yet still reads.
 */
export const OLD_NAMES = Object.freeze({
  stepId: 'rootItemId',
  reportsTo: 'sessionId',
  runId: 'sessionGroupId',
  passId: 'runRecordId',
  stepStatus: 'lineageStatus',
  stepCompletedAt: 'lineageCompletedAt',
  stepFeedbackCount: 'lineageFeedbackCount',
  stepBasis: 'lineageBasis',
  stepStatusBasis: 'lineageStatusBasis'
});

/**
 * The key each name is STORED under: since R3 (LIN-4626), the new name itself. Every store query, projection, index spec
 * and compare-and-set names the stored key through this table (`STORED_KEYS.stepId`, never a literal), so the flip from
 * the old keys (R1's window, when this table named them) to the new was this one change. The order that made it safe:
 * R3's migration first set every new key from the stored old one (overwriting, because R1 bumped the counters on the
 * old key only) and built the new indexes; then this table flipped and the writers stopped writing the old names; then
 * the migration dropped the old indexes and removed the old keys. A document holding both reads by the new name.
 */
export const STORED_KEYS = Object.freeze(Object.fromEntries(Object.keys(OLD_NAMES).map((name) => [name, name])));

/**
 * The records layer's names (a record is a snapshot document in the records store): a pass's step (`lineage` before),
 * the pass a record is filed under (`run` before). Stored under the new names since R3; answered under both until R4.
 */
export const RECORD_KEYS = Object.freeze({ step: 'step', pass: 'pass' });
export const OLD_RECORD_NAMES = Object.freeze({ step: 'lineage', pass: 'run' });
export const PASS_KIND = 'pass';
/** The pass kind's old value: a pass record was stored as kind `run` until R3's migration rewrote it. */
export const OLD_PASS_KIND = 'run';
/**
 * The kind value a pass record is STORED under: `pass` since R3 (`run` during R1's window, so a rollback read it).
 * A find by the pass kind asks for both values (`PASS_KINDS`, lib/records-store.js `find`) until R4: a record written
 * before R3's kind phase ran still carries `run`.
 */
export const STORED_KINDS = Object.freeze({ [PASS_KIND]: PASS_KIND });
/** Every kind value a pass record may carry: `pass`, and `run` until R3's kind phase has rewritten every record. */
export const PASS_KINDS = Object.freeze([PASS_KIND, OLD_PASS_KIND]);
/** The kind value to query or store for a kind named in the new vocabulary (`pass` → the stored `run`). */
export const storedKindOf = (kind) => STORED_KINDS[kind] ?? kind;
/** Whether a record (or a kind string) is a pass. */
export const isPassKind = (kindOrRecord) => PASS_KINDS.includes(typeof kindOrRecord === 'string' ? kindOrRecord : kindOrRecord?.kind);

const PAIRS = Object.entries(OLD_NAMES);
const RECORD_PAIRS = Object.entries(OLD_RECORD_NAMES);

/**
 * A copy of `obj` with each new name it holds mirrored under its old name (OLD_NAMES), for an ANSWER until R4. Since
 * R3 no writer calls it: documents are stored under the new names only. A new name that is absent leaves the old one as
 * it is (sparse fields stay sparse). `pairs` picks the table (dispatch rows by default).
 * @template T
 * @param {T} obj
 * @param {Array<[string, string]>} [pairs]
 * @returns {T}
 */
export function withOldNames(obj, pairs = PAIRS) {
  if (!obj || typeof obj !== 'object') return obj;
  let out = obj;
  for (const [newName, oldName] of pairs) {
    if (!Object.prototype.hasOwnProperty.call(obj, newName)) continue;
    if (out === obj) out = { ...obj };
    out[oldName] = obj[newName];
  }
  return out;
}

/** `withOldNames` over the records layer's names (`step` → `lineage`, `pass` → `run`), for an answer. */
export const withOldRecordNames = (obj) => withOldNames(obj, RECORD_PAIRS);

/**
 * A record as an answer shows it until R4: its fields under both names (`step`/`lineage`, `pass`/`run`) and a
 * pass record's kind under its new name, `pass` (a kind is one value, so it carries the new one).
 */
export function withBothRecordNames(snap) {
  if (!snap || typeof snap !== 'object') return snap;
  const both = withOldNames(withNewNames(snap, RECORD_PAIRS), RECORD_PAIRS);
  return isPassKind(snap) && snap.kind !== PASS_KIND ? { ...both, kind: PASS_KIND } : both;
}

/**
 * A copy of `obj` with each new name filled from its old key when only the old key is there: an old document read
 * for an answer, so the answer carries both names (R1: responses carry both until R4).
 */
export function withNewNames(obj, pairs = PAIRS) {
  if (!obj || typeof obj !== 'object') return obj;
  let out = obj;
  for (const [newName, oldName] of pairs) {
    if (Object.prototype.hasOwnProperty.call(obj, newName) || !Object.prototype.hasOwnProperty.call(obj, oldName)) continue;
    if (out === obj) out = { ...obj };
    out[newName] = obj[oldName];
  }
  return out;
}

/** An answer carrying both names: the new ones filled from old documents, the old ones mirrored from new. */
export const withBothNames = (obj, pairs = PAIRS) => withOldNames(withNewNames(obj, pairs), pairs);

/** The name a value is NOT stored under: the old name since the flip (it was the new name during R1's window). */
const otherName = (newName) => (STORED_KEYS[newName] === newName ? OLD_NAMES[newName] : newName);
const otherRecordName = (newName) => (RECORD_KEYS[newName] === newName ? OLD_RECORD_NAMES[newName] : newName);

/**
 * A stored step value read under either name, the STORED key first: `stepValueOf(row, 'stepStatus')`. The stored key
 * (STORED_KEYS) is the one a counter is incremented under (`stepBasis` and `stepFeedbackCount` are bumped with `$inc`
 * on it alone), so on a row holding both names the other copy may be stale. `??`, so a stored zero is kept (a count of
 * 0 is a count).
 * @param {Object|null|undefined} row
 * @param {keyof typeof STORED_KEYS} newName
 */
export function stepValueOf(row, newName) {
  if (!row) return null;
  return row[STORED_KEYS[newName]] ?? row[otherName(newName)] ?? null;
}

/** A record's step: the stored key first (`step` since R3), else its old name (`lineage`). */
export const recordStepOf = (rec) => rec?.[RECORD_KEYS.step] ?? rec?.[otherRecordName('step')] ?? null;
/** The pass a record is filed under: the stored key first (`pass` since R3), else its old name (`run`). */
export const recordPassOf = (rec) => rec?.[RECORD_KEYS.pass] ?? rec?.[otherRecordName('pass')] ?? null;

// ─── Stored rows: read both names, the stored one first ───────────────────────────────────────────────────────

/**
 * A stored value read under either name: the STORED key (STORED_KEYS) first, then the other. Since R3 the stored key is
 * the new name, the only one Harbour writes, so on a document still holding both (before the migration's unset phase)
 * the old copy may be stale and the new one wins; the old name is read only when the new one is absent. `||`, as the
 * readers before LIN-4624 did: an empty string reads as absent. (Request bodies never meet this order:
 * `acceptWireNames` refuses two names with two values.)
 * @param {Object|null|undefined} row
 * @param {keyof typeof STORED_KEYS} newName
 * @returns {*}
 */
function storedFirst(row, newName) {
  return row?.[STORED_KEYS[newName]] || row?.[otherName(newName)] || null;
}

/**
 * The step id stored on a row (`rootItemId` before LIN-4624, `stepId` after). The one accessor every reader of the
 * stored field goes through.
 * @param {{stepId?: string|null, rootItemId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function stepIdOf(row) {
  return storedFirst(row, 'stepId');
}

/**
 * The delivery a row reports to, whose step its wakes reach (`sessionId` before LIN-4624, `reportsTo` after).
 * @param {{reportsTo?: string|null, sessionId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function reportsToOf(row) {
  return storedFirst(row, 'reportsTo');
}

/**
 * The run id stored on a row (`sessionGroupId` before LIN-4624, `runId` after): an autopilot's workers and wakes carry
 * the autopilot's id; a fresh root carries its own.
 * @param {{runId?: string|null, sessionGroupId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function runIdOf(row) {
  return storedFirst(row, 'runId');
}

/**
 * The pass a row or a proxy token names (`runRecordId` before LIN-4624, `passId` after): a credential minted before R1
 * carried only the old name until R3's migration added the new one.
 * @param {{passId?: string|null, runRecordId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function passIdOf(row) {
  return storedFirst(row, 'passId');
}
