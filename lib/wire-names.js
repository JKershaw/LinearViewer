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
 *             a stored row, record or proxy token under either name, the stored key (STORED_KEYS) first. Harbour writes
 *             both names during the window (`withOldNames`) and answers with both (`withBothNames`); rows and
 *             credentials written before R1 carry only the old ones until R3's migration.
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
 * The one key an old-name use is counted under, in memory and in the durable store: `<input>:<oldName>` for a name
 * row, `<input>:<field>=<oldValue>` for a value row.
 * @param {{input: string, oldName?: string, field?: string, oldValue?: string}} r
 */
export const oldNameUseKey = (r) => (r.oldValue !== undefined ? `${r.input}:${r.field}=${r.oldValue}` : `${r.input}:${r.oldName}`);

let usesSince = new Date().toISOString();
const uses = new Map();
let recorder = null;

/**
 * Installs the durable recorder every old-name use is also sent to (server.js passes the wire-name-uses store's
 * `record`, lib/wire-name-uses-store.js). This module imports nothing, so the store is handed in rather than imported.
 * The recorder is called after the input has been accepted and may return a promise; a fault (thrown or rejected) is
 * logged and never reaches the request. `null` removes it. Returns the recorder it replaced, so a test can restore it.
 * @param {((use: Object) => (void|Promise<void>))|null} fn
 */
export function setOldNameRecorder(fn) {
  const was = recorder;
  recorder = typeof fn === 'function' ? fn : null;
  return was;
}

function recordDurably(use) {
  if (!recorder) return;
  const fail = (err) => console.warn(`wire-names: old-name use ${use.key} not recorded: ${err?.message ?? err}`);
  try {
    const p = recorder(use);
    if (p && typeof p.then === 'function') p.then(undefined, fail);
  } catch (err) {
    fail(err);
  }
}

function countOldName(r) {
  const key = oldNameUseKey(r);
  const was = uses.get(key);
  uses.set(key, { count: (was?.count ?? 0) + 1, lastAt: new Date().toISOString() });
  recordDurably(r.oldValue !== undefined
    ? { key, input: r.input, field: r.field, oldValue: r.oldValue, newValue: r.newValue }
    : { key, input: r.input, oldName: r.oldName, newName: r.newName });
}

/**
 * Old-name uses since this process started (or the last reset): every row of the table, so an input never used reads
 * zero with the window it covers (`since`), not absent. Process-local, for tests and a quick look: it says nothing
 * about another instance or an earlier process. R4's evidence is the durable count (lib/wire-name-uses-store.js,
 * read at `GET /api/proxy/wire-names`), which every use here is also sent to.
 * @returns {{since: string, inputs: Array<{input: string, oldName: string, newName: string, count: number, lastAt: string|null}>}}
 */
export function oldNameUses() {
  return {
    since: usesSince,
    inputs: INBOUND_NAMES.map(({ input, oldName, newName }) => {
      const u = uses.get(oldNameUseKey({ input, oldName }));
      return { input, oldName, newName, count: u?.count ?? 0, lastAt: u?.lastAt ?? null };
    }),
    values: INBOUND_VALUES.map(({ input, field, oldValue, newValue }) => {
      const u = uses.get(oldNameUseKey({ input, field, oldValue }));
      return { input, field, oldValue, newValue, count: u?.count ?? 0, lastAt: u?.lastAt ?? null };
    })
  };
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

/** Clears the counts and restarts the window. For tests. */
export function resetOldNameUses() {
  uses.clear();
  usesSince = new Date().toISOString();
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

// ─── Stored names during the window ───────────────────────────────────────────────────────────────────────────

/**
 * Each new stored name and the old key it was stored under before LIN-4624. During the window Harbour writes BOTH
 * (`withOldNames`), and a store query, projection, index or compare-and-set names the OLD key through this table
 * (`STORED_KEYS.stepId`, never the literal), because every document has it: rows written before R1 carry only the old
 * key, rows written since carry both. Why both and not only the new:
 *   - the request-usage upsert is keyed on a unique {urlKey, rootItemId, requestId}: an upsert keyed on the new name
 *     would miss a document stored under the old one and write a second (a doubled cost);
 *   - the step-state write is a compare-and-set on `lineageStatusBasis`, and four indexes serve the step and run reads;
 *   - a rollback of R1 stays safe: the code before it reads only the old keys, which are still written.
 * R3's migration (LIN-4626) backfills the new names on old documents and builds the new indexes; then this table
 * flips to the new names and `withOldNames` goes, so the migration has no window where a query misses a document.
 */
export const STORED_KEYS = Object.freeze({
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
 * The records layer's stored names (a record is a snapshot document in the records store): a pass's step (`lineage`
 * before), the pass a record is filed under (`run` before), and the pass kind itself (kind `run` before).
 */
export const RECORD_KEYS = Object.freeze({ step: 'lineage', pass: 'run' });
export const PASS_KIND = 'pass';
/**
 * The kind value a pass record is STORED under during the window: `run`, as every build writes it (the build before
 * R1 reads only `run`, so writing `pass` would make a rollback lose every pass opened since). Answers show `pass`
 * (`withBothRecordNames`); R3 rewrites the stored value and flips this.
 */
export const STORED_KINDS = Object.freeze({ [PASS_KIND]: 'run' });
/** Every stored kind value a pass record may carry: `run` until R3 rewrites it, `pass` after. */
export const PASS_KINDS = Object.freeze([PASS_KIND, STORED_KINDS[PASS_KIND]]);
/** The kind value to query or store for a kind named in the new vocabulary (`pass` → the stored `run`). */
export const storedKindOf = (kind) => STORED_KINDS[kind] ?? kind;
/** Whether a record (or a kind string) is a pass. */
export const isPassKind = (kindOrRecord) => PASS_KINDS.includes(typeof kindOrRecord === 'string' ? kindOrRecord : kindOrRecord?.kind);

const PAIRS = Object.entries(STORED_KEYS);
const RECORD_PAIRS = Object.entries(RECORD_KEYS);

/**
 * A copy of `obj` with each new name it holds mirrored under its old key (STORED_KEYS), for a write or an answer
 * during the window. Works on a document, a `$set` or `$inc` body, or a projection. A new name that is absent leaves
 * the old key as it is (sparse fields stay sparse). `pairs` picks the table (dispatch rows by default).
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

/** `withOldNames` over the records layer's names (`step` → `lineage`, `pass` → `run`). */
export const withOldRecordNames = (obj) => withOldNames(obj, RECORD_PAIRS);

/**
 * A record as an answer shows it during the window: its fields under both names (`step`/`lineage`, `pass`/`run`) and a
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

/**
 * A stored step value read under either name, the STORED key first: `stepValueOf(row, 'stepStatus')`. The stored key
 * (STORED_KEYS) is the one every document has and the one a counter is incremented under: `stepBasis` and
 * `stepFeedbackCount` are bumped with `$inc` on the stored key only, because an `$inc` of the new name on a row stored
 * before R1 would start it from zero beside the real count. The new names are written whenever the values are set (the
 * derive), so they are a snapshot as of the last derive. `??`, so a stored zero is kept (a count of 0 is a count).
 * @param {Object|null|undefined} row
 * @param {keyof typeof STORED_KEYS} newName
 */
export function stepValueOf(row, newName) {
  if (!row) return null;
  return row[STORED_KEYS[newName]] ?? row[newName] ?? null;
}

/** A record's step: the stored key first (`lineage` during the window, see `storedFirst`), else `step`. */
export const recordStepOf = (rec) => rec?.[RECORD_KEYS.step] ?? rec?.step ?? null;
/** The pass a record is filed under: the stored key first (`run` during the window), else `pass`. */
export const recordPassOf = (rec) => rec?.[RECORD_KEYS.pass] ?? rec?.pass ?? null;

// ─── Stored rows: read both names, the stored one first ───────────────────────────────────────────────────────

/**
 * A stored value read under either name: the STORED key (STORED_KEYS) first, then the other. During the window the
 * stored key is the old one, and it is the one every build writes, this one and the build before it: a rollback of R1,
 * or anything that writes the old name only, moves the old key and leaves the new one stale, so the old key is the
 * authoritative copy. A document R3 has migrated has only the new name and reads by it. When R3 flips STORED_KEYS to
 * the new names, the new name wins. `||`, as the readers before LIN-4624 did: an empty string reads as absent.
 * (Request bodies never meet this order: `acceptWireNames` refuses two names with two values.)
 * @param {Object|null|undefined} row
 * @param {keyof typeof STORED_KEYS} newName
 * @returns {*}
 */
function storedFirst(row, newName) {
  return row?.[STORED_KEYS[newName]] || row?.[newName] || null;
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
 * The pass a row or a proxy token names (`runRecordId` before LIN-4624, `passId` after): credentials minted before R1
 * carry the old name until R3 rewrites them.
 * @param {{passId?: string|null, runRecordId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function passIdOf(row) {
  return storedFirst(row, 'passId');
}
