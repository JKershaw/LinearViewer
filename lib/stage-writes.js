// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a stage may write (LIN-4253, LIN-4251): the value every stage kind's record (lib/prompts/stage-kinds.js) declares as `writes`.
 * Since LIN-4492 it also owns who minted a token (`TOKEN_ORIGIN`, `personMint`, `dispatchMintOptions`, at the end):
 * the stamp and the origin travel together through every mint, so they have one owner.
 *
 * A dependency-free leaf, so the templates can import it to declare, the dispatch preamble can
 * import it to know the vocabulary, and the proxy (lib/stage-write-gate.js, lib/proxy-tokens.js,
 * routes/proxy-writes.js) can import it to enforce the allowance table below (LIN-4468). Neither imports the template registry: the preamble
 * stays registry-free (lib/proxy-preamble.js), and dispatch-entrance resolves a stage's value
 * from its template and passes it down (lib/prompt-templates.js `stageWrites`).
 *
 * - `work` (the default): reversible work: code, branches, PRs, ticket updates; closed with PR evidence. LIN-4533: a stage
 *   run's work token posts no comment (`isStageRunToken`): its report is records.
 * - `none`: a reading pass (look-into, retro). Changes no ticket; reports its findings in the session.
 * - `one-comment`: a read-only stage (context, and the LIN-4248 Surveys). LIN-4533: its only writes are records. The
 *   wire value is kept, as tokens persist it; the comment it used to post is its report, the final message on its run
 *   record. It writes nothing to the ticket.
 * - `blind-comment`: the blind read (LIN-4437). LIN-4533: its only writes are records (its verdict and its finds), like
 *   `one-comment`; the one comment it used to post is retired. It is also a read limit:
 *   that ticket is only the name of the change,
 *   not something to read, so its endpoint hints carry no brief, issue-detail or relations line
 *   (lib/proxy-preamble.js).
 * - `ticket-fields`: triage. Changes this ticket's labels, priority, state and project (LIN-4533: no comments); no code,
 *   no branches, no PRs, no new tickets, no rewrite of its description.
 *
 * Every stamp, these included, may write records (`recordWrite`, LIN-4493: any actor may write any kind), except that a
 * verdict whose judgement is a stage kind is written only by that stage (LIN-4416, lib/records/check.js verdictWriterProblems).
 * Since LIN-4495 the prompts that write records are in: the hand-off protocol (lib/prompts/handoff-words.js,
 * rendered by lib/proxy-preamble.js) names them for every run-bearing stage, so each stage's `intent` still
 * describes its ticket writes only and the records writes come from that protocol.
 *
 * Named for what it controls, not `readOnly`: a boolean cannot say "ticket fields and a comment,
 * nothing else", which triage needs.
 *
 * Relation to the reading pass (STAGE_INTENT's reading-pass lines): a stage is a reading pass exactly
 * when its `writes` is `none`, `one-comment` or `blind-comment`. Each record in lib/prompts/stage-kinds.js
 * writes its own `intent` (`blind-comment` has its own line, which names no ticket), and
 * tests/unit/lin-4253-stage-traits.test.js checks that `intent` against `writes`: it is the witness of the relation. Since LIN-4437 the name
 * `writes` also covers a read limit (`blind-comment`). Grounding (GROUNDING_BY_KIND) is a separate
 * decision.
 *
 * It imports nothing, so it stays a leaf.
 */

export const WRITES = Object.freeze({
  WORK: 'work',
  NONE: 'none',
  ONE_COMMENT: 'one-comment',
  BLIND_COMMENT: 'blind-comment',
  TICKET_FIELDS: 'ticket-fields'
});

/** The accepted values, for the preamble's guard and the completeness test. */
export const WRITES_VALUES = Object.freeze(Object.values(WRITES));

/**
 * LIN-4468: the allowance a stamped token enforces, held in code (the proxy refuses; the prompt
 * only says). Each stage's `writes` is stamped on its proxy token at mint and carried through the
 * exchange onto `req` (lib/proxy-tokens.js, routes/proxy.js). The table is plain data, keyed by
 * operation names: the SPEC keys of routes/proxy-writes.js for ticket writes, and a name for each
 * other write route that a stage token could reach (the `requireWriteScope` / `requireStageWrite`
 * mounts in routes/proxy*.js). It names no second classification of SPEC.
 *
 * A stamp is one of:
 * - `null` (unstamped, a legacy or stage-less mint): unrestricted, as today.
 * - `work` with no ticket (every dispatched run): unrestricted, as today.
 * - `work` with a ticket (a task-page Copy, LIN-4673): only `TICKET_BOUND_OPS`, each on that ticket.
 * - any other `WRITES` value: only the operations listed for it below are allowed.
 *
 * Default deny: an operation a restricted stamp does not list is refused. A stamp outside
 * `WRITES_VALUES` fails closed to `none` (`normalizeWritesStamp`).
 */

/** Every operation the table can name. A route that enforces a write names one of these, and the mount fails loudly on any other. */
export const STAGE_WRITE_OPS = Object.freeze([
  // Ticket writes (routes/proxy-writes.js; the keys of its SPEC table).
  'createIssue', 'updateIssue', 'appendDescription', 'replaceDescription',
  'createComment', 'deleteComment', 'updateComment', 'attachment',
  'createRelation', 'deleteRelation', 'addLabel', 'removeLabel',
  // LIN-3092: a label catalog write (POST /api/proxy/labels). Repo-wide, never one ticket's, so it is in no
  // restricted allowance and not in TICKET_BOUND_OPS: default deny keeps it from reading stages and Copy tokens.
  'createLabel',
  // Other writes a stage token could reach.
  'dispatch', 'periodicalMint', 'kickoff', 'agentStatus', 'haltSet', 'haltClear', 'modelRouting',
  'runnerHeartbeat', 'runnerTake', 'runnerFeedback', 'runnerUsage',
  // LIN-4493: the records routes (routes/proxy-records.js). Allowed to every stamp: any actor may write any kind (a verdict only by its judge, LIN-4416)
  // (layer §3.2). Its records reads are gated apart, by the blind-read refusal in that router.
  'recordWrite'
]);

/** The `updateIssue` body fields a `ticket-fields` stamp may set (triage: state, project and priority). */
export const TICKET_FIELDS_UPDATE = Object.freeze(['stateId', 'projectId', 'priority', 'priorityLevel']);

/** Every `updateIssue` body field the PATCH reads, so a field outside the allowance is named, not dropped. */
export const ISSUE_PATCH_FIELDS = Object.freeze(['title', 'description', 'stateId', 'assigneeId', 'priority', 'priorityLevel', 'projectId', 'parentId', 'cycleId']);

const ALLOWED_OPS = Object.freeze({
  [WRITES.NONE]: Object.freeze(['recordWrite']),
  // LIN-4533: a stage run posts no tracker comment (`isStageRunToken` withholds it from the work stamp too). What a comment
  // carried goes into records (the run's account, its findings, its change and its verdict), so these classes lose `createComment`.
  [WRITES.ONE_COMMENT]: Object.freeze(['recordWrite']),
  [WRITES.BLIND_COMMENT]: Object.freeze(['recordWrite']),
  [WRITES.TICKET_FIELDS]: Object.freeze(['updateIssue', 'addLabel', 'removeLabel', 'recordWrite'])
});

/**
 * Normalise a stamp read from a token document or a caller. `undefined`/`null` stays `null`
 * (unstamped). A known value is returned as is. Anything else is `none`, so a corrupt stamp
 * refuses rather than widening.
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeWritesStamp(value) {
  if (value === undefined || value === null) return null;
  return WRITES_VALUES.includes(value) ? value : WRITES.NONE;
}

/** True when the stamp narrows anything: every stamp except unstamped and `work`. */
export function isRestrictedStamp(stamp) {
  const value = normalizeWritesStamp(stamp);
  return value !== null && value !== WRITES.WORK;
}

/**
 * LIN-4673: the operations a ticket-bound `work` token (`isTicketBoundStamp`) may perform. Each is a write whose route
 * resolves the ticket it lands on and compares it with the target: `guardTarget` in routes/proxy-writes.js, or, for
 * `createIssue`, the child rule there (`refusedByCopyParent`: the parent the create names must be the target).
 * `recordWrite` is the one exception: it is allowed to every stamp, and routes/proxy-records.js never reads the
 * token's target, so a ticket-bound token can write records `in` any task (see finding-42f22a6c, recorded to project).
 * An operation keyed only on another object's id (`deleteComment`, `updateComment`, `deleteRelation`: their routes act on
 * the comment's or relation's own id and never read the ticket) is left out, as is every non-ticket write (dispatch,
 * kickoff, halt, model routing, agent status, the runner routes). Default deny: an operation added to STAGE_WRITE_OPS
 * is refused to a ticket-bound token until it is listed here, and the census in
 * tests/unit/lin-4468-stage-write-allowance.test.js fails on a `by-id` row listed here.
 */
export const TICKET_BOUND_OPS = Object.freeze([
  'updateIssue', 'appendDescription', 'replaceDescription', 'createComment', 'attachment',
  'createRelation', 'addLabel', 'removeLabel', 'createIssue', 'recordWrite'
]);

/**
 * LIN-4673: a `work` stamp that carries a ticket is held to that ticket. Only a Copy mint makes one
 * (`copyMintOptions`): every dispatch mint goes through `stampMintOptions`, which stores no target for `work`, so a
 * dispatched run stays unrestricted. Kept apart from `isRestrictedStamp`, which still means "a stamp other than work".
 * @param {unknown} stamp
 * @param {unknown} target
 * @returns {boolean}
 */
export function isTicketBoundStamp(stamp, target) {
  return normalizeWritesStamp(stamp) === WRITES.WORK && typeof target === 'string' && target.trim() !== '';
}

/** True when a token may write only to its one ticket: a restricted stamp, or a ticket-bound `work` stamp (LIN-4673). */
export function isHeldToTarget(stamp, target) {
  return isRestrictedStamp(stamp) || isTicketBoundStamp(stamp, target);
}

/**
 * May a token carrying `stamp` perform operation `op`? The coarse, route-level check: it knows
 * no ticket's identity. Ticket matching is the second enforcement point (routes/proxy-writes.js, after the
 * provider read).
 * @param {unknown} stamp
 * @param {string} op - one of STAGE_WRITE_OPS
 * @param {{fields?: string[], target?: string|null}} [options] - the `updateIssue` body fields present, for the triage
 *   field rule, and the token's ticket (`writesTarget`), which makes a `work` stamp ticket-bound (LIN-4673)
 * @returns {boolean}
 */
export function stageWriteAllows(stamp, op, options = {}) {
  const { fields = [], origin = null, target = null } = options;
  const passId = (options?.passId || null);
  const value = normalizeWritesStamp(stamp);
  if (value === null) return true;
  // LIN-4673: a work stamp with a ticket (a Copy) may make only the writes that are checked against that ticket.
  if (isTicketBoundStamp(value, target) && !TICKET_BOUND_OPS.includes(op)) return false;
  // LIN-4533: the work stamp is shared by every dispatched run, so the one comment it may not post is a stage run's: the
  // run's report is its change record and its final message. An unstamped or person-minted token keeps it.
  if (value === WRITES.WORK) return !(op === 'createComment' && isStageRunToken({ origin, passId }));
  if (!ALLOWED_OPS[value].includes(op)) return false;
  if (op === 'updateIssue' && value === WRITES.TICKET_FIELDS) {
    return fields.every(field => TICKET_FIELDS_UPDATE.includes(field));
  }
  return true;
}

/**
 * Two issue references name the same ticket: equal once trimmed and case-folded. A literal
 * match is the cheap first check; a provider-resolved id match is the second.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function sameTicketKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = a.trim().toLowerCase();
  return left !== '' && left === b.trim().toLowerCase();
}

/**
 * The mint options a stage stamp adds. An unrestricted stamp (unstamped, or `work`) adds nothing:
 * it mints exactly as a token with no stamp does, so the unrestricted mint shapes are unchanged. A
 * restricted stamp adds its `writes` and its one ticket (`null` fails closed: no ticket is writable).
 * @param {unknown} writes
 * @param {string|null|undefined} writesTarget
 * @returns {{writes?: string, writesTarget?: string|null}}
 */
export function stampMintOptions(writes, writesTarget) {
  if (!isRestrictedStamp(writes)) return {};
  return { writes: normalizeWritesStamp(writes), writesTarget: writesTarget ?? null };
}

/**
 * LIN-4673: the stamp a task-page Copy mint carries. A Copy names the ticket its prompt is for, and its token is held
 * to that ticket whatever its stage: a restricted stage keeps its own stamp (`stampMintOptions`), and `work` (plan,
 * research, implementation...) or an unknown stage stores `work` WITH the ticket, which `isTicketBoundStamp` reads.
 * This is the only mint that stores a target on `work`, so dispatched runs (`stampMintOptions`) are unchanged.
 * @param {unknown} writes - the stage's `writes` (lib/prompt-templates.js `stageWrites`); unknown is `work`
 * @param {string} ticket - the ticket the copied prompt is for (non-empty)
 * @returns {{writes: string, writesTarget: string}}
 */
export function copyMintOptions(writes, ticket) {
  const value = normalizeWritesStamp(writes) ?? WRITES.WORK;
  if (value !== WRITES.WORK) return stampMintOptions(value, ticket);
  return { writes: WRITES.WORK, writesTarget: ticket };
}

/**
 * LIN-4492: who minted a proxy token. `origin` is set at mint and never widened by a later hop:
 * - `person`: a credential a person holds (the tokens page, the `+proxy` toggle, owner-issued grants,
 *   test mints). It acts as that person, so a write it makes is filed as `person:<createdBy>`.
 * - `dispatch`: a credential Harbour minted for a dispatched session. It may write records only as the
 *   run it names (`passId`), so an agent's hand-off is never filed as a person's.
 * A token with no `origin` predates run identity, or is a mint nobody classified; `writerOf` (lib/run-lineage.js)
 * refuses it in the records routes (routes/proxy-records.js, LIN-4493): such a write is answered 403
 * `predates-run-identity`.
 */
export const TOKEN_ORIGIN = Object.freeze({ PERSON: 'person', DISPATCH: 'dispatch' });

/**
 * Who a proxy credential reads as, for the records query log (lib/records-store.js logQuery): `run:<id>` for a dispatch
 * credential that names its run, `dispatch:no-run` for one that names none, `person:<account>` for a person's mint, or
 * null for a credential minted before origin was recorded. One rule for every records read: the records routes
 * (routes/proxy-records.js) and the brief (routes/proxy-compute.js, LIN-4536).
 * @param {{proxyOrigin?: string|null, proxyPassId?: string|null, proxyCreatedBy?: string|null}} req
 * @returns {string|null}
 */
export function proxyAskerOf(req) {
  if (req.proxyOrigin === TOKEN_ORIGIN.DISPATCH) return req.proxyPassId ? `run:${req.proxyPassId}` : 'dispatch:no-run';
  if (req.proxyOrigin === TOKEN_ORIGIN.PERSON && req.proxyCreatedBy) return `person:${req.proxyCreatedBy}`;
  return null;
}

/**
 * The marker that proves a `person` origin came through the person-mint helper below. Module-private:
 * the two proxy-token mint methods read it, and nothing else can set it. The census
 * (tests/unit/lin-4492-mint-census.test.js) pins `personMint(` to the two person sites.
 */
const PERSON_MINT = Symbol('harbour.person-mint');

/**
 * The options a person's own mint carries: `origin: 'person'`, marked as the person-mint helper.
 * Spread into the proxy-token mint options by the routes where a person mints.
 * @param {Object} [options] - the mint's own options
 * @returns {Object} `options` with `origin: 'person'` and the marker
 */
export function personMint(options = {}) {
  return { ...options, origin: TOKEN_ORIGIN.PERSON, [PERSON_MINT]: true };
}

/** True when `options` came through `personMint`. */
export function isPersonMint(options) {
  return options?.[PERSON_MINT] === true;
}

/**
 * LIN-4533: is this token a stage run's? A dispatch mint that names its run (`passId`) is one: stage rows start their
 * own run, and the run's report goes into records, so such a token posts no tracker comment. A person's token, and a
 * dispatch token with no run, are not: they keep the comment.
 * @param {{origin?: string|null, passId?: string|null}} [token]
 * @returns {boolean}
 */
export function isStageRunToken(token = {}) {
  const passId = (token?.passId || null);
  return token.origin === TOKEN_ORIGIN.DISPATCH && typeof passId === 'string' && passId !== '';
}

/**
 * The origin and run a dispatch mint carries (LIN-4492). Every mint a dispatched session makes names
 * the origin `dispatch`; the run is sparse: a row with no run (a collective participant; a fresh kind-less `custom` row) carries origin
 * without a run, and `writerOf` (lib/run-lineage.js) refuses its records writes with that reason (routes/proxy-records.js, LIN-4493).
 * A row that does start or inherit a run carries it: a FRESH autopilot kickoff starts its own since LIN-4531 (`startsRunRow` in
 * lib/run-identity.js), and an autopilot kickoff's follow-up inherits the run it resumes. The stage stamp (`writes`, `writesTarget`) rides along unchanged.
 * @param {{writes?: unknown, writesTarget?: string|null, passId?: string|null}} [args]
 * @returns {{origin: 'dispatch', passId?: string, writes?: string, writesTarget?: string|null}}
 */
export function dispatchMintOptions(args = {}) {
  const { writes = null, writesTarget = null } = args;
  const passId = args.passId || null;
  return {
    origin: TOKEN_ORIGIN.DISPATCH,
    ...(typeof passId === 'string' && passId ? { passId } : {}),
    ...stampMintOptions(writes, writesTarget)
  };
}
