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
 *             R4 lands only when every input has read zero old-name uses for a session's life (7 days).
 *   Stored.   `stepIdOf`, `reportsToOf`, `runIdOf`, `passIdOf` read a stored row (or proxy token) under either name,
 *             the new one first. Harbour writes the new names; rows and credentials written before R3's migration
 *             still carry the old ones.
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

let usesSince = new Date().toISOString();
const uses = new Map();

function countOldName(r) {
  const key = `${r.input}\u0000${r.oldName}`;
  const was = uses.get(key);
  uses.set(key, { count: (was?.count ?? 0) + 1, lastAt: new Date().toISOString() });
}

/**
 * Old-name uses since this process started (or the last reset): every row of the table, so an input never used reads
 * zero with the window it covers (`since`), not absent. Process-local: it says nothing about another instance or an
 * earlier process.
 * @returns {{since: string, inputs: Array<{input: string, oldName: string, newName: string, count: number, lastAt: string|null}>}}
 */
export function oldNameUses() {
  return {
    since: usesSince,
    inputs: INBOUND_NAMES.map(({ input, oldName, newName }) => {
      const u = uses.get(`${input}\u0000${oldName}`);
      return { input, oldName, newName, count: u?.count ?? 0, lastAt: u?.lastAt ?? null };
    })
  };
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

// ─── Stored rows: read both names, the new one first ──────────────────────────────────────────────────────────

/**
 * The step id stored on a row: `stepId`, else `rootItemId` (rows written before R3's migration). The one accessor
 * every reader of the stored field goes through.
 * @param {{stepId?: string|null, rootItemId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function stepIdOf(row) {
  return row?.stepId || row?.rootItemId || null;
}

/**
 * The delivery a row reports to (whose step its wakes reach): `reportsTo`, else `sessionId`.
 * @param {{reportsTo?: string|null, sessionId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function reportsToOf(row) {
  return row?.reportsTo || row?.sessionId || null;
}

/**
 * The run id stored on a row: `runId`, else `sessionGroupId` (an autopilot's workers and wakes carry the autopilot's
 * id; a fresh root carries its own).
 * @param {{runId?: string|null, sessionGroupId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function runIdOf(row) {
  return row?.runId || row?.sessionGroupId || null;
}

/**
 * The pass a row or a proxy token names: `passId`, else `runRecordId` (credentials minted before R1 carry it until
 * R3 rewrites them).
 * @param {{passId?: string|null, runRecordId?: string|null}|null|undefined} row
 * @returns {string|null}
 */
export function passIdOf(row) {
  return row?.passId || row?.runRecordId || null;
}
