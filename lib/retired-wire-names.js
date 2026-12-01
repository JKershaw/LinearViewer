/**
 * The retired wire names (LIN-4627, R4 of LIN-4617). The vocabulary is docs/architecture/runs-and-steps.md: a step is
 * `stepId`, the delivery a row reports to is `reportsTo`, a run is `runId`, and the records layer's turn is a pass
 * (`pass`, kind `pass`). LIN-4624 (R1) accepted both names on every input for a compatibility window; R4 ended the window,
 * so an input that still sends an old name is refused 422 `RETIRED_WIRE_NAME`, naming the new name, never translated.
 * (The LIN-4541 pattern: a stale client is told what replaced the name, out loud.)
 *
 * This is the one table of those names, and the code-side twin of the glossary: the retired-names census
 * (tests/unit/lin-4624-retired-names-census.test.js) allows it to spell them. Every input that used to accept an old name
 * asks it first, before it reads the body. Nothing else maps an old name to a new one: there is no translator.
 *
 * In-process callers (the dispatch store's list and history reads) cannot be answered with a status: an old name there
 * is a caller's bug, so `throwIfRetiredName` throws a `TypeError` carrying the same code.
 *
 * This module imports nothing, so any layer may call it.
 */

/** The input ids: one per route (or reader) that once accepted an old name. */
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
  RECORDS_FIND: 'records-find',
  HISTORY_FILTER: 'history-filter'
});

const I = WIRE_INPUTS;
const name = (input, oldName, newName, where) => Object.freeze({ input, oldName, newName, where });

/**
 * One row per (input, retired name). The Flight Companion's `sessionId` named the session page's entity, which P3
 * renamed a run (`/run/:id`), so its replacement is `runId`, not the row field's `reportsTo`.
 */
export const RETIRED_NAMES = Object.freeze([
  name(I.RUNNER_FEEDBACK, 'rootItemId', 'stepId', 'POST /api/proxy/runner/feedback/:id'),
  name(I.DISPATCH_FEEDBACK, 'rootItemId', 'stepId', 'POST /api/dispatch/feedback/:itemId'),
  name(I.PROXY_DISPATCH, 'sessionId', 'reportsTo', 'POST /api/proxy/dispatch'),
  name(I.DISPATCH, 'sessionId', 'reportsTo', 'POST /workspace/:urlKey/api/dispatch'),
  name(I.RECOMMEND_AND_DISPATCH, 'sessionId', 'reportsTo', 'POST /api/proxy/recommend-and-dispatch'),
  name(I.AUTOPILOT_KICKOFF, 'sessionId', 'reportsTo', 'POST /api/proxy/autopilot/kickoff'),
  name(I.FLIGHT_COMPANION_FOLLOW_UP, 'sessionId', 'runId', 'POST /workspace/:urlKey/api/flight-companion/approve-follow-up'),
  name(I.RECORDS_WRITE, 'run', 'pass', 'POST /api/proxy/records'),
  name(I.RECORDS_REVISE, 'run', 'pass', 'POST /api/proxy/records/:id/revise'),
  name(I.RECORDS_END, 'run', 'pass', 'POST /api/proxy/records/:id/end'),
  name(I.RECORDS_LINK, 'run', 'pass', 'POST /api/proxy/records/:id/link'),
  name(I.HISTORY_FILTER, 'sessionId', 'reportsTo', 'dispatch store list and history reads (lib/dispatch-store.js)'),
  name(I.HISTORY_FILTER, 'sessionGroupId', 'runId', 'dispatch store list and history reads (lib/dispatch-store.js)'),
  name(I.HISTORY_FILTER, 'rootItemId', 'stepId', 'dispatch store list and history reads (lib/dispatch-store.js)')
]);

/** One row per (input, field, retired value): the pass kind's old value, `run`. */
export const RETIRED_VALUES = Object.freeze([
  Object.freeze({ input: I.RECORDS_FIND, field: 'kind', oldValue: 'run', newValue: 'pass', where: 'GET /api/proxy/records?kind=' }),
  Object.freeze({ input: I.RECORDS_WRITE, field: 'kind', oldValue: 'run', newValue: 'pass', where: 'POST /api/proxy/records' })
]);

/** The refusal's code, for routes, callers and tests to match on. */
export const RETIRED_WIRE_NAME = 'RETIRED_WIRE_NAME';

/** The refusal's text for a retired name: it names the replacement. */
export const retiredNameMessage = (oldName, newName) =>
  `"${oldName}" is a retired name: send "${newName}" instead (docs/architecture/runs-and-steps.md)`;

/** The refusal's text for a retired value. */
export const retiredValueMessage = (field, oldValue, newValue) =>
  `${field} "${oldValue}" is a retired value: send ${field} "${newValue}" instead (docs/architecture/runs-and-steps.md)`;

const KNOWN_INPUTS = new Set(Object.values(WIRE_INPUTS));
const present = (body, key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;

/**
 * The refusal for a body (or query) that carries a retired name for this input, or null when it carries none. A name
 * whose value is `undefined` is absent. Anything not a plain object carries no names.
 * @param {string} input one of WIRE_INPUTS
 * @param {*} body
 * @returns {{status: 422, error: string, code: string, retired: string, use: string}|null}
 */
export function retiredNameRefusal(input, body) {
  if (!KNOWN_INPUTS.has(input)) throw new Error(`retired-wire-names: unknown input "${input}"`);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const hit = RETIRED_NAMES.find((r) => r.input === input && present(body, r.oldName));
  return hit
    ? { status: 422, error: retiredNameMessage(hit.oldName, hit.newName), code: RETIRED_WIRE_NAME, retired: hit.oldName, use: hit.newName }
    : null;
}

/**
 * The refusal for a retired value in one field of one input, or null.
 * @param {string} input one of WIRE_INPUTS
 * @param {string} field
 * @param {*} value
 * @returns {{status: 422, error: string, code: string, retired: string, use: string}|null}
 */
export function retiredValueRefusal(input, field, value) {
  if (!KNOWN_INPUTS.has(input)) throw new Error(`retired-wire-names: unknown input "${input}"`);
  const hit = RETIRED_VALUES.find((r) => r.input === input && r.field === field && r.oldValue === value);
  return hit
    ? { status: 422, error: retiredValueMessage(field, hit.oldValue, hit.newValue), code: RETIRED_WIRE_NAME, retired: `${field}=${hit.oldValue}`, use: `${field}=${hit.newValue}` }
    : null;
}

/**
 * For an in-process input: throws a `TypeError` with `code: RETIRED_WIRE_NAME` when the options carry a retired name,
 * else returns them unchanged.
 * @template T
 * @param {string} input one of WIRE_INPUTS
 * @param {T} opts
 * @returns {T}
 */
export function throwIfRetiredName(input, opts) {
  const refused = retiredNameRefusal(input, opts);
  if (refused) throw Object.assign(new TypeError(refused.error), { code: refused.code, retired: refused.retired, use: refused.use });
  return opts;
}
