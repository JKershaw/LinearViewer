/**
 * The retired wire names (LIN-4627, R4 of LIN-4617). The vocabulary is docs/architecture/runs-and-steps.md: a step is
 * `stepId`, the delivery a row reports to is `reportsTo`, a run is `runId`, and the records layer's turn is a pass
 * (`pass`, kind `pass`). LIN-4624 (R1) accepted both names on every input for a compatibility window; R4 ended the window,
 * so an input that still sends an old name is refused 422 `RETIRED_WIRE_NAME`, naming the new name, never translated.
 * (The LIN-4541 pattern: a stale client is told what replaced the name, out loud.)
 *
 * This is the one table of those names, and the code-side twin of the glossary: the retired-names census
 * (tests/unit/lin-4627-retired-names-census.test.js) allows it to spell them. Every input that used to accept an old name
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

/**
 * The whole rename table, old name to new (docs/architecture/runs-and-steps.md, plan-c7b596d2): the wire fields above,
 * the stored keys R3 migrated (LIN-4626) and the records layer's names. This module is the code-side twin of the glossary,
 * so it is the one place in code that spells them: the retired-names census and the tests that need an old name as data
 * read them from here.
 */
export const RENAMED = Object.freeze({
  rootItemId: 'stepId',
  sessionId: 'reportsTo',
  sessionGroupId: 'runId',
  runRecordId: 'passId',
  run: 'pass',
  lineage: 'step',
  lineageStatus: 'stepStatus',
  lineageCompletedAt: 'stepCompletedAt',
  lineageFeedbackCount: 'stepFeedbackCount',
  lineageBasis: 'stepBasis',
  lineageStatusBasis: 'stepStatusBasis'
});

/**
 * The old names a census can match by spelling. A row's `sessionId`, the records layer's `run` and a record's `lineage`
 * are left out: each word also names something else (an agent's own session, a run, a lineage in prose).
 */
export const SPELLED_RETIRED_NAMES = Object.freeze(Object.keys(RENAMED).filter((n) => !['sessionId', 'run', 'lineage'].includes(n)));

/**
 * The code names the rename retired (modules and functions, LIN-4620 to LIN-4627): the step-state rule's old modules and
 * functions, the compatibility window's alias helpers, tables and count store, deleted by R4, and the run domain's
 * "session" names LIN-4617's review found (a run is a run, a task page's delivery is an attempt).
 */
export const RETIRED_CODE_NAMES = Object.freeze([
  'deriveLineageFields', '_buildSessions', 'getSessionsForWorkspace', 'getSessionsForIssue', 'getSessionsFor',
  'lineage-membership', 'dispatch-lineage-status', 'dispatch-lineage',
  'wire-names', 'wire-name-uses-store', 'acceptWireNames', 'acceptWireValue', 'WIRE_NAME_CONFLICT', 'wireNameConflictMessage',
  'INBOUND_NAMES', 'INBOUND_VALUES', 'setOldNameRecorder', 'oldNameUseKey', 'createWireNameUsesStore',
  'stepIdOf', 'reportsToOf', 'runIdOf', 'passIdOf', 'stepValueOf', 'recordStepOf', 'recordPassOf', 'stepIdOfRow',
  'withOldNames', 'withNewNames', 'withBothNames', 'withOldRecordNames', 'withBothRecordNames',
  'STORED_KEYS', 'STORED_KINDS', 'PASS_KINDS', 'OLD_NAMES', 'OLD_RECORD_NAMES', 'RECORD_KEYS', 'storedKindOf',
  'validateSessionId', 'MAX_SESSION_ID_LENGTH', 'RESERVED_SESSION_ID',
  'oldStepKeySessionCount', 'oldStepKeyOutboxCount',
  // LIN-4617 (finding-071a00da, finding-fb1383f0): the run domain's names that called a run or an attempt a "session",
  // and the 24-hour Runs tab window that was named as recent activity (docs/architecture/runs-and-steps.md).
  'render-session', 'sessions-view', 'dashboard-session-state', 'renderSessionPage', 'buildSessionCounts', 'toSessionView',
  'SessionsSection', 'sessionIdByLoop', 'sessionIdOf', 'childSessionId', 'runStatesOfSession', 'sessionIsTerminal',
  'readSessionById', 'pointReadSession', 'pointReadSessionFor', 'countDistinctTasksForSession', '_assembleSession',
  '_sessionWindow', 'buildSessionPayload', 'deriveSessionStatus', 'deriveSessionWaiting', 'isStandaloneSession',
  'splitSessionsFeed', 'mergeSessions', 'sessionStateOf', 'sessionFactsOf', 'toSessions', 'sessionMessage',
  'sessionSummaryOf', 'runSessionsOf', 'sessionsVisible', 'sessionsLine', 'STEP_OF_SESSION_STATE', 'ACTIVE_WINDOW_MS',
  'recentlyActiveAt',
  // LIN-4617 (decision-4a2b325a, verdict-bb458180): the Runs page client's run-meaning "session" names and its
  // segment-meaning "run" names, the Ship's Biscuit's run-source helpers, the rollup's hash and the timeline's input.
  'sessionIndex', 'expandedSessions', 'knownSessions', 'warnedSessions', 'toggleSession', 'repaintSessionBody',
  'repaintSession', 'refreshSessionCard', 'sessionSignature', 'sessionHref', 'fillSessionHead', 'makeSessionCard',
  'applySessionState', 'diffSessionList', 'renderSessionBody', 'ensureSessionDetail', 'ensureSessionContext',
  'sessionParkedWait', 'sessionsUrl', 'pollSessions', 'compactWaitSessions', 'waitingSessions', 'SESSION_PILL',
  'shortSessionId', 'runsByLineage', 'runsByTask', 'runSummaryState', 'runSummaryFetched', 'ensureRunSummary',
  'storeRunSummary', 'isTerminalRun', 'RUN_STATE',
  'sessionToSource', 'sessionOutcome', 'hashSession', 'hashSessionFn',
  'list_task_sessions', 'get_session', 'list_active_sessions', 'projectActiveSession', 'selectSessionLane',
  'foldSessionLane', 'requireSessionStores', 'SESSION_LANE_PRECEDENCE'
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
