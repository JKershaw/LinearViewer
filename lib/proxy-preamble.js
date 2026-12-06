// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared proxy-context preamble for dispatched prompts.
 *
 * Extracted from routes/proxy.js (LIN-733) so non-proxy dispatch seams — the
 * feedback-triage enqueue in routes/workspace-api-feedback.js — append the SAME
 * "Workspace API access" block as the proxy dispatch endpoints, byte-identical,
 * rather than re-typing the prose. One source of truth for the access block.
 */

import { HANDOFF_BLOCK, CLOSE_OUT_LINE } from './prompts/handoff-words.js';
import { BOOTSTRAP_TOKEN_TTL_SECONDS } from './proxy-tokens.js';
import { READ_WRITE } from './proxy-scopes.js';
import { ownerlessCompatEnabled } from './ownerless-token-policy.js';
import { ownerMintRefusal } from './owner-mint-refusals.js';
import { WRITES, WRITES_VALUES, dispatchMintOptions } from './stage-writes.js';
import { BRIEF_HINT, UNTRUSTED_TEXT } from './records/words.js';
import { harnessRow } from './dispatch-harnesses.js';

/**
 * Single source of truth for the out-of-band token branch (LIN-1155). "MCP" in its
 * name means the structured `bootstrapToken` field and the local broker; the name
 * stays so its callers stay as they are (LIN-4734).
 *
 * Returns true ONLY for an explicit, resolved harness whose row in the harness table
 * (lib/dispatch-harnesses.js) says `token: 'field'`: `claude-code` and, from LIN-4734,
 * `codex` (case-insensitive, trimmed). A null/absent/empty harness returns FALSE by
 * design (decision A): null means "the consumer's own default", and until the
 * Simple Dispatcher MCP server (LIN-1156) is live there is no out-of-band channel
 * to deliver the token — so an unspecified harness keeps the historical prose
 * block, byte-identical, with zero blast radius. Flipping the default so an absent
 * harness resolves to claude-code is the deliberately-separate LIN-1159 (blocked
 * on LIN-1155 + LIN-1156), not this predicate.
 *
 * @param {string|null|undefined} harness - The RESOLVED execution harness
 * @returns {boolean} true iff the token should travel as the structured field + MCP
 */
export function shouldUseMcpTokenField(harness) {
  return typeof harness === 'string' && harnessRow(harness.trim().toLowerCase())?.token === 'field';
}

/**
 * Declared-mint refusal taxonomy (LIN-3138 / LIN-3134 Decisions 3, 4).
 *
 * `mintGrantBootstrap` (LIN-3059's file, not edited here) throws a structural
 * refusal with `{code, status, retryable}` — one of the four codes below, or the
 * single transient code `OWNER_CHECK_UNAVAILABLE` (retryable). S2's declared
 * branch and S3's helper share this one definition so the taxonomy lives once.
 */
export const STRUCTURAL_GRANT_REFUSAL_CODES = [
  'WORKSPACE_OWNER_UNSET', 'GRANT_OWNER_ONLY', 'GRANT_OWNERLESS', 'INVALID_GRANTS'
];

export function isStructuralGrantRefusal(err) {
  return !!err && typeof err.code === 'string' && STRUCTURAL_GRANT_REFUSAL_CODES.includes(err.code);
}

/**
 * Any coded declared-mint refusal: the structural codes above plus the one
 * transient `OWNER_CHECK_UNAVAILABLE` (LIN-3136). The launch sites (kickoff M1,
 * session dispatch M2, feedback autopilot M4) use it to turn a refusal into its
 * coded response instead of the generic `proxyAttachFailed` / 500 mapping.
 */
export function isCodedGrantRefusal(err) {
  return isStructuralGrantRefusal(err) || (!!err && err.code === 'OWNER_CHECK_UNAVAILABLE');
}

/**
 * The human-facing response for a coded refusal at a declared LAUNCH site
 * (LIN-3136: kickoff M1, session dispatch M2, feedback autopilot M4). The
 * refusal's own `err.message` reads "Grant bootstrap mint refused: <CODE>", so
 * the text comes from the shared owner-mint vocabulary instead, naming the
 * credential (`subject`) being launched. `INVALID_GRANTS` is not an owner
 * outcome and so is not in that vocabulary; it gets a fixed sentence.
 *
 * @param {Error & {code: string, status?: number}} err - a coded refusal (see isCodedGrantRefusal)
 * @param {string} subject - e.g. 'an autopilot launch credential'
 * @returns {{status: number, code: string, retryable: boolean, error: string}}
 */
export function codedGrantRefusalResponse(err, subject) {
  const known = ownerMintRefusal(err.code, subject);
  if (known) return { status: known.status, code: known.code, retryable: known.retryable, error: known.error };
  const noun = subject.charAt(0).toUpperCase() + subject.slice(1);
  return {
    status: typeof err.status === 'number' ? err.status : 400,
    code: err.code,
    retryable: false,
    error: `${noun} could not be declared (${err.code}).`
  };
}

/**
 * Builds the local pre-mint refusal for a declared call whose inputs (or a
 * record read from the store) are unusable — the exact `{code, status,
 * retryable}` shape of `grantRefusal` in lib/proxy-tokens.js (which is private;
 * neither exported nor edited here). A test pins shape parity against a real
 * `mintGrantBootstrap` refusal.
 */
function declaredMintRefusal(code, status) {
  const err = new Error(`declared resume record is unusable (${code})`);
  err.code = code;
  err.status = status;
  err.retryable = false;
  return err;
}

/** Logs record corruption with ids/codes only — never any field VALUES. */
function logResumeRecordCorrupt(urlKey, code) {
  console.error('[dispatch] resume-record-corrupt', { urlKey, code });
}

/**
 * Validates a persisted declared record before the helper mints from it
 * (LIN-3134 Decision 3). Presence of a record selects the declared branch; this
 * rejects a corrupt one structurally rather than falling to the plain path.
 * Grant-name membership stays with `mintGrantBootstrap`, which refuses an
 * unknown name with its own INVALID_GRANTS.
 */
function validateDeclaredRecord(record, urlKey) {
  const refuse = (code, status) => {
    logResumeRecordCorrupt(urlKey, code);
    throw declaredMintRefusal(code, status);
  };
  if (!record || typeof record !== 'object' || Array.isArray(record)) return refuse('INVALID_GRANTS', 400);
  if (!Array.isArray(record.grants) || record.grants.length === 0) return refuse('INVALID_GRANTS', 400);
  if (typeof record.workspaceId !== 'string' || record.workspaceId.trim() === '') return refuse('INVALID_GRANTS', 400);
  if (typeof record.site !== 'string' || record.site.trim() === '') return refuse('INVALID_GRANTS', 400);
  if (typeof record.ownerAccountId !== 'string' || record.ownerAccountId.trim() === '') return refuse('GRANT_OWNERLESS', 503);
}

/**
 * The default execution harness Harbour interposes at the proxy dispatch boundary
 * when a dispatch resolves with no explicit harness and no workspace default
 * (LIN-1159 — the deliberately-separate "flip the default" step referenced in the
 * shouldUseMcpTokenField note above).
 *
 * Before this, an absent/null resolved harness meant "the consumer's own default"
 * and kept the historical token-in-prose block — which is the COMMON dispatch case
 * and exactly the path the 2026-07-07 injection refusal tripped. Interposing
 * `claude-code` makes the LIN-1155 shouldUseMcpTokenField gate fire on that common
 * path, so the bootstrap token travels out-of-band as the structured MCP field
 * instead of injectable prose. Gated on LIN-1155 (the field + gate) and LIN-1156
 * (Simple Dispatcher's MCP token exchange) both being live — flipping earlier would
 * strip token delivery with no replacement channel.
 */
export const DEFAULT_DISPATCH_HARNESS = 'claude-code';

/**
 * Applies the LIN-1159 default to an already-resolved harness. Returns the harness
 * unchanged when it is a non-empty string — an explicit dispatch harness or a
 * workspace default, INCLUDING non-claude-code values like `opencode`, which stay
 * untouched — else DEFAULT_DISPATCH_HARNESS. This is the single boundary seam that
 * flips the common (null-harness) proxy dispatch onto the MCP token-field path; it
 * must be applied AFTER explicit/workspace resolution and BEFORE the value is
 * threaded into attachProxyContext + the dispatch item.
 *
 * @param {string|null|undefined} resolvedHarness - harness after explicit/workspace resolution
 * @returns {string} the harness to use for the dispatch
 */
export function applyDefaultDispatchHarness(resolvedHarness) {
  return (typeof resolvedHarness === 'string' && resolvedHarness.trim())
    ? resolvedHarness
    : DEFAULT_DISPATCH_HARNESS;
}

/**
 * The affirmative half of the authn≠authz split (LIN-1409). Both `exchangeLines`
 * branches below state only what the channel does NOT authorize (irreversible
 * actions); nothing told the worker what the dispatch DOES authorize, so a worker
 * could form the false belief "I have no authorization to begin" and stop before
 * doing the reversible work it was dispatched to do — the gap LIN-1365 left one
 * step earlier in the lifecycle (it added the negative half here and the
 * affirmative half only to the orchestrator kickoff, `autopilot-kickoff.js:346-355`,
 * which a dispatched worker never sees). This mirrors that kickoff wording without
 * importing it (LIN-1269 owns that file live).
 *
 * Drafted as a plain statement of what reversible work the dispatch authorizes —
 * NOT as reassurance about the channel's trustworthiness. LIN-1365's commit
 * message records why: over-asserting trustworthiness ("live proof", "already
 * authenticated", "itself the proof") pattern-matches an injection pre-warm, so a
 * careful model discounts the whole authority story, including the legitimate
 * review Approve. Adding that flavor of sentence here would recreate the exact
 * defect LIN-1365 fixed, one step earlier.
 */
const REVERSIBLE_WORK_MANDATE = 'Being dispatched here is your mandate for the reversible work — investigate, edit, open PRs, write records: do not hold your first call, or any call, waiting for a live reply before you start.';

/**
 * The read-only mandate for a `one-comment` stage (LIN-4248, generalised by LIN-4251 away from
 * "forecast" and "the surveyed ticket": context and the Surveys share it). Replaces REVERSIBLE_WORK_MANDATE.
 * LIN-4533: the stamp keeps its wire name, but the stage posts no comment; its report is its final message.
 */
const ONE_COMMENT_MANDATE = 'Being dispatched here is a read-only stage: investigate and read freely, but do not change code, branches or pull requests; your writes are the hand-offs your run records (findings, below), and no comment on the ticket: your report is your final message, kept on your run\'s record. Do not hold your first call, or any call, waiting for a live reply before you start.';

/**
 * The blind read's mandate (LIN-4437, `blind-comment`): read-only like `one-comment`, and the
 * ticket is only the change's name (LIN-4533: no comment goes there; the verdict and finds are records). Names no read of it.
 */
const BLIND_COMMENT_MANDATE = 'Being dispatched here is a blind read: read the repository as your task says, and nothing on the tracker; do not change code, branches or pull requests; your writes are your verdict record (LIN-4520: the verdict lives only there) and the hand-offs your run records (findings, below), and no comment on the ticket; do not hold your first call, or any call, waiting for a live reply before you start.';

/** The reading-pass mandate for a `none` stage (LIN-4251: look-into, retro). It writes nothing; it reports. */
/** LIN-4495: a dispatch that starts no run (a kind-less row, collective, chat; a fresh kickoff starts one since LIN-4531) files no records: its writes are refused. */
const RUNLESS_HANDOFF_LINE = 'This dispatch starts no run, so records writes are refused for it: name each hand-off in your final message instead.';

const NONE_MANDATE = 'Being dispatched here is a reading pass: investigate and read freely, but do not change code, branches or pull requests; report your findings in this session, record each hand-off your run owes as a finding (below), and do not hold your first call, or any call, waiting for a live reply before you start.';

/** The triage mandate for a `ticket-fields` stage (LIN-4251: triage). Tracker writes only, no code and no new tickets. */
const TICKET_FIELDS_MANDATE = 'Being dispatched here is to triage the ticket named in your task: investigate freely, and you may change its labels, priority, state and project. Do not comment on it, change code, branches or pull requests, and do not hold your first call, or any call, waiting for a live reply before you start.';

/**
 * LIN-4277: the lead-in every closing opens with (the runner's report-back line and the start of the
 * phone-home line). Each value's closing is this plus its own tail, so the shared words exist once.
 * The tests keep literal copies of the whole closing on purpose, so a drift here fails there.
 */
const CLOSING_LEAD_IN = 'Your runner reports back automatically when this session stops — you do not\nneed to curl anything to phone home. Just END with ';

/**
 * LIN-4253 / LIN-4251: what each stage `writes` value changes in the block. `work` (the default)
 * keeps REVERSIBLE_WORK_MANDATE and the PR-evidence closing, byte-identical. The other values each
 * get the mandate that says what they may write, and a closing that asks for that and no PR. The
 * value is resolved from the stage's template by dispatch-entrance and passed down: this module never
 * imports the template registry, so it cannot know a stage name. Adding a value means adding a row
 * here, a template declaring it, and a test row (lin-4248-survey-preamble.test.js loops over the values).
 */
const WRITES_BLOCK = Object.freeze({
  [WRITES.WORK]: Object.freeze({
    mandate: REVERSIBLE_WORK_MANDATE,
    closing: `${CLOSING_LEAD_IN}a concise summary that\nnames concrete evidence: PR link, commit SHA, and CI/test result, so the\nreport carries proof rather than a bare "done".`
  }),
  [WRITES.NONE]: Object.freeze({
    mandate: NONE_MANDATE,
    closing: `${CLOSING_LEAD_IN}your findings and the sources they\ncame from, so the report carries proof rather than a bare "done".`
  }),
  [WRITES.ONE_COMMENT]: Object.freeze({
    mandate: ONE_COMMENT_MANDATE,
    closing: `${CLOSING_LEAD_IN}your findings and the sources they\ncame from, so the report carries proof rather than a bare "done".`
  }),
  [WRITES.BLIND_COMMENT]: Object.freeze({
    mandate: BLIND_COMMENT_MANDATE,
    closing: `${CLOSING_LEAD_IN}your verdict record and the change it read,\nso the report carries proof rather than a bare "done".`
  }),
  [WRITES.TICKET_FIELDS]: Object.freeze({
    mandate: TICKET_FIELDS_MANDATE,
    closing: `${CLOSING_LEAD_IN}each field change you made (field,\nbefore and after, and the reason), each change you intended but could not apply through the\nworkspace API, so the report carries proof\nrather than a bare "done".`
  })
});

/**
 * Resolves a stage's `writes` for the block (LIN-4253). Absent (`null`/`undefined`: a dispatch kind
 * with no template, such as `custom`) is the default, `work`. Any other value must be a known one: a
 * stage that declares a write mode this block cannot render must not dispatch with the wrong one, so
 * an unknown value throws. attachProxyContext calls this before it mints, so a refusal spends no token.
 * @param {string|null|undefined} writes
 * @returns {string} A value of WRITES_VALUES
 * @throws {Error} when `writes` is not a known value
 */
export function resolveWrites(writes) {
  if (writes === undefined || writes === null) return WRITES.WORK;
  if (WRITES_VALUES.includes(writes)) return writes;
  throw new Error(`Unknown stage writes "${writes}": declare one of ${WRITES_VALUES.join(', ')} on the template (lib/stage-writes.js)`);
}

/**
 * LIN-4277: the one endpoint-hint ladder, for every `writes`. A branch is its text as parts: a plain
 * string, or an update clause (see {@link updateClause}) at the exact place the update-the-workspace
 * clause sits in the `work` hints. `work` renders each clause as written; every other value renders
 * `otherwise`, the full stop that ends the sentence without it (LIN-4251: only `work` updates the
 * workspace). Each branch's parts keep work's line breaks, so a non-work hint breaks where `work`
 * does; tests/fixtures/lin-4251-work-blocks.json pins the `work` bytes.
 */
function updateClause(work) {
  return { work, otherwise: '.' };
}

/**
 * LIN-4277: the eight endpoint-hint branches (issue or not, and the three provider flags) as parts,
 * and LIN-4437's blind-read branch, which replaces them all with the records route (LIN-4533: no comment).
 * See the note on {@link renderEndpointHints} for how a value picks its text from them.
 */
function endpointHintParts({ apiBase, issueIdentifier, issueDetailSupported, relationsSupported, searchSupported, writesValue }) {
  // LIN-4437: the blind read's hint names only the records route its verdict and finds go to. No brief, issue-detail,
  // relations or search line: each would point the reader at the ticket it must not read.
  if (writesValue === WRITES.BLIND_COMMENT) {
    return issueIdentifier
      ? [`Your verdict and your finds are records, written with POST ${apiBase}/api/proxy/records. ${issueIdentifier} is only the name of the change, not something to read or to comment on.`]
      : ['Your verdict and your finds are records, written with POST ' + apiBase + '/api/proxy/records; nothing on the tracker is yours to read or to comment on.'];
  }
  // Per-issue examples only make sense when we actually have an identifier; otherwise fall back to
  // generic discovery endpoints (avoids rendering a malformed ".../issues/your task" with a literal space).
  // LIN-4536: the brief is the records brief, read for this credential's own run; no `?run=` is needed.
  const brief = issueIdentifier
    ? `Start from your brief: GET ${apiBase}/api/proxy/brief/${issueIdentifier}`
    : `Once you pick a task, start from its brief (GET ${apiBase}/api/proxy/brief/{id}).`;
  if (issueIdentifier) {
    // The brief opens with the task as filed (lib/records/brief.js part 1). BRIEF_HINT (lib/records/words.js) is the one
    // wording of that; this surface adds only its framing.
    const opens = `(it opens with ${BRIEF_HINT}; `;
    if (issueDetailSupported) {
      const detail = `${brief}\n${opens}read it before the raw\n`
        + `description). Use GET ${apiBase}/api/proxy/issues/${issueIdentifier} for full raw detail`;
      return relationsSupported
        ? [`${detail}\nand /relations/${issueIdentifier}`, updateClause(', and update the workspace as you work (status, labels).')]
        : [detail, updateClause('\nand update the workspace as you work (status, labels).')];
    }
    const lead = `${brief}\n${opens}this provider does not\n`
      + 'support raw reads of a ticket, so the brief holds its records, not its description)';
    return searchSupported
      ? [`${lead}. Use GET\n${apiBase}/api/proxy/search?q=… to find related tasks by text`, updateClause(', and update the workspace\nas you work (status, labels).')]
      : [lead, updateClause(', and\nupdate the workspace as you work (status, labels).')];
  }
  const pull = `${brief}\nUse the proxy to pull context (e.g. GET ${apiBase}/api/proxy/`;
  if (issueDetailSupported) {
    return searchSupported
      ? [`${pull}stack, /search?q=…,\n/issues/{id})`, updateClause(' and to update the workspace as you work (status, labels).')]
      : [`${pull}stack, /issues/{id})`, updateClause('\nand to update the workspace as you work (status, labels).')];
  }
  return searchSupported
    ? [`${pull}stack, /search?q=…)`, updateClause('\nand to update the workspace as you work (status, labels).')]
    : [`${pull}stack)`, updateClause(' and to update\nthe workspace as you work (status, labels).')];
}

/**
 * LIN-4277: renders {@link endpointHintParts} for one `writes`. `work` takes each clause's `work` text,
 * so its bytes are whatever the parts say (the fixture proves they did not move); every other value
 * takes `otherwise`. Nothing is regex-stripped from rendered text: the clause is data, not a suffix.
 */
function renderEndpointHints(parts, writesValue) {
  const isWork = writesValue === WRITES.WORK;
  return parts.map(part => (typeof part === 'string' ? part : (isWork ? part.work : part.otherwise))).join('');
}

/**
 * Builds the proxy-context block appended to a dispatched prompt so the worker
 * inherits this workspace's API access — the richer replacement for the
 * old local MCP. The wording is source-neutral (the proxy is one contract
 * across providers; this workspace happens to be Linear-backed today). It does
 * NOT teach phone-home: the dispatch runner's own Stop
 * hook reports back automatically when the session ends, so reporting is a
 * harness concern, not a prompt concern. We only ask the worker to END with an
 * evidence-rich summary, so whatever the hook forwards carries proof rather
 * than a bare "done" (the invariant-2 / LIN-292 discipline, applied at source).
 *
 * CREDENTIAL CONTAINMENT (LIN-376): the embedded `token` is a SINGLE-USE BOOTSTRAP,
 * not a working token and never the caller's own standing credential. The worker's
 * first call exchanges it at POST /api/proxy/token for a multi-use working token;
 * the bootstrap is spent by that exchange. So this durable prompt (queue, history,
 * log, clipboard, and GET .../dispatch/:id/prompt) carries a credential that is
 * inert the instant the agent starts. A leaked prompt leaks only an already-spent
 * bootstrap.
 *
 * TOKEN DELIVERY (LIN-1155): `tokenDelivery` selects how the worker is told to
 * reach this workspace's API. `'prose'` (default) embeds the single-use bootstrap
 * inline and instructs a curl exchange — the historical behaviour, kept
 * byte-identical for every prose harness (opencode). `'mcp'` embeds NO token and
 * NO curl exchange: a field-token harness (claude-code, codex) instead reaches the API through its
 * own localhost credential-injecting broker (`HARBOUR_LOCAL_BASE`, LIN-1375) with
 * ordinary unauthenticated calls, so the prompt text carries no credential for a
 * prompt-injection guard to trip on. The contextual guidance (brief endpoint,
 * evidence discipline, catalog) is identical across both modes — only the "how
 * you reach the API" block swaps.
 *
 * PROVIDER IDENTITY (LIN-2354): `providerDisplayName` names the backing provider
 * in the "currently backed by X" clause. Omit it (or pass `null`) when the
 * caller has not resolved a DECLARED provider identity — the clause is then
 * dropped entirely rather than guessing. Callers must never pass a value that
 * merely fell back to a legacy default (`getProviderForWorkspace`'s Linear
 * fallback, or `req.resolvedProvider.displayName` read without checking
 * `.declared`) — that reproduces the exact defect this param exists to fix.
 *
 * STAGE WRITES (LIN-4248, LIN-4253, LIN-4251): a non-`work` `writes` swaps the mandate sentence and
 * the closing sentence for its own variant (`none`, `one-comment`, `blind-comment`, `ticket-fields`),
 * and drops the update-the-workspace clause from the endpoint hints (`blind-comment`, LIN-4437,
 * replaces the hints whole: no brief, issue-detail or relations line). `work` (or none) yields the historical block,
 * byte-identical.
 *
 * @param {Object} params
 * @param {string} params.baseUrl - e.g. https://host
 * @param {string} params.token - Single-use BOOTSTRAP token to embed (prose mode only)
 * @param {string} [params.issueIdentifier] - e.g. "LIN-42"
 * @param {'prose'|'mcp'} [params.tokenDelivery='prose'] - How the worker reaches this workspace's API
 * @param {string|null} [params.providerDisplayName=null] - The resolved provider's
 *   declared display name (e.g. "Linear", "GitHub Issues"). `null`/omitted ⇒ the
 *   "currently backed by X" clause is dropped, not hedged.
 * @param {Object|null} [params.providerUi=null] - The resolved provider's `ui`
 *   capability summary (LIN-2804). Gates ONLY the endpoint hints (`endpointHintParts`) below
 *   on `providerUi.issueDetail`/`.relations`/`.search` — swapping the `/issues/{id}`/
 *   `/relations` hint for a brief+search alternative when unsupported, and further
 *   dropping the `/search` mention (review Finding 1) when the provider supports
 *   neither `issueDetail` nor `search` (e.g. Jira), leaving a
 *   brief-only fallback rather than trading one 422 hint for another.
 *   `exchangeLines` (the credential-delivery half) is never touched by this param —
 *   see the note above the `endpointHints` construction. `providerUi?.issueDetail !==
 *   false` (not a truthy check) is what makes omitted/null default to
 *   full-capability, so every existing caller that passes no `providerUi` stays
 *   byte-identical.
 * @param {string|null} [params.writes=null] - The stage's `writes` (LIN-4253, lib/stage-writes.js).
 *   Any value other than `work` changes the mandate, the closing and the update clause (LIN-4251);
 *   `null`/omitted is `work`, the historical block. An unknown value throws (see {@link resolveWrites}).
 * @returns {string} Block to append to the prompt
 */
export function buildProxyContextPreamble({ baseUrl, token, issueIdentifier, tokenDelivery = 'prose', providerDisplayName = null, providerUi = null, writes = null, passId = null }) {
  // LIN-4253: the one gate, keyed by the stage's declared `writes`. Each value gets its own mandate
  // and closing; `work` gets the historical block.
  const writesValue = resolveWrites(writes);
  const { mandate, closing } = WRITES_BLOCK[writesValue];
  // ONE channel per mode (LIN-1372 / LIN-1362 residue). In mcp/broker mode the worker
  // is told to reach the API through its localhost credential-injecting broker
  // ($HARBOUR_LOCAL_BASE, LIN-1375), so EVERY endpoint reference below must use that
  // same base. A block that says "call the local proxy" but then hands out external
  // ${baseUrl} URLs reads as a channel contradiction and trips the agent's injection
  // guard at the irreversible gate (the LIN-1403 close-out refusals). Prose mode keeps
  // ${baseUrl} — the worker holds a token for it — so that path stays byte-identical.
  const apiBase = tokenDelivery === 'mcp' ? '$HARBOUR_LOCAL_BASE' : baseUrl;
  // LIN-2804: gate the endpoint-hint text (only) on the resolved provider's real
  // read support, so a GitHub/Jira workspace is never pointed at a
  // `/issues/{id}`/`/relations` read that 422s (`CAPABILITY_NOT_SUPPORTED`).
  // `!== false` (not a truthy check) is what makes omitted/null `providerUi` default
  // to full-capability, matching every other caller's byte-identical expectation.
  const issueDetailSupported = providerUi?.issueDetail !== false;
  const relationsSupported = providerUi?.relations !== false;
  // LIN-2804 review Finding 1: `/search` is itself capability-gated
  // (routes/proxy-reads.js's `denyIfUnsupported(provider, 'search', ...)`), so the
  // issueDetail-unsupported fallback must not assume `/search` is a safe landing —
  // a provider may support neither. `!== false` for the same
  // omitted/null-defaults-to-full-capability reason as the other two flags.
  const searchSupported = providerUi?.search !== false;
  // LIN-4277 / LIN-4251: one ladder for every `writes`. `work` renders the update clause; every other
  // value renders the same hints without it (see endpointHintParts).
  const endpointHints = renderEndpointHints(
    endpointHintParts({ apiBase, issueIdentifier, issueDetailSupported, relationsSupported, searchSupported, writesValue }),
    writesValue
  );
  // How the worker reaches this workspace's API. The prose block embeds the
  // single-use bootstrap + a curl exchange (historical, byte-identical for
  // prose harnesses). The mcp block embeds NO token and NO curl — a field-token
  // harness (claude-code, codex) instead reaches the API through its own localhost
  // credential-injecting broker (`HARBOUR_LOCAL_BASE`, LIN-1375), so the prompt
  // text is credential-free.
  const exchangeLines = tokenDelivery === 'mcp'
    ? [
        `This workspace's own dispatch API is available locally at the URL in your`,
        `HARBOUR_LOCAL_BASE environment variable — make ordinary unauthenticated calls to it`,
        `(curl "$HARBOUR_LOCAL_BASE/api/proxy/...", no Authorization header); the local proxy`,
        `adds credentials for you.`,
        // Write-verb opt-in (LIN-1948, fix 1). MCP BRANCH ONLY — the header is
        // read by the local broker, which no prose-harness worker goes through,
        // so stating it in the prose branch would be actively misleading. A
        // guarded verb without it comes back 403 with the remedy in the body,
        // which is a live refusal and not a dead credential (LIN-1985).
        `Reads (GET) need nothing extra. For a WRITE (POST/PATCH/DELETE) add the header`,
        `\`X-Harbour-Intent: write\` — the local proxy refuses write verbs without it with a`,
        `403 naming this remedy, so a write is deliberate rather than accidentally armed.`,
        mandate,
        `That local proxy was provisioned by this workspace's own Harbour control-plane out-of-band before this session started; it is not a third-party service. Reaching it authenticates the channel; it does not by itself authorize irreversible actions: merge and Done are gated separately on a recorded review Approve and ${CLOSE_OUT_LINE}.`
      ]
    : [
        `FIRST, exchange your single-use bootstrap token for a working token:`,
        `  curl -X POST -H "Authorization: Bearer ${token}" ${baseUrl}/api/proxy/token`,
        `  → { "token": "<WORKING_TOKEN>", "scope": "readWrite", "expiresAt": "...", "notes": "…" }`,
        `Then send \`Authorization: Bearer <WORKING_TOKEN>\` (read+write) on every call below.`,
        `The token above is single-use — this exchange spends it — so treat the working token as your credential from here on.`,
        mandate,
        `You have this bootstrap because a real dispatch just happened; the exchange response is your first call against this workspace's own Harbour control-plane, not a third-party service. That authenticates the channel; it does not by itself authorize irreversible actions: merge and Done are gated separately on a recorded review Approve and ${CLOSE_OUT_LINE}.`
      ];
  return [
    '',
    '',
    '---',
    '## Workspace API access (auto-appended)',
    '',
    `You have a workspace API proxy for this workspace (source-neutral${providerDisplayName ? `; currently backed by ${providerDisplayName}` : ''}). Base: ${apiBase}/api/proxy`,
    '',
    // LIN-4492: the run this credential writes as (lib/run-identity.js). Absent for a row that starts no run.
    ...(passId ? [`Your pass: ${passId}.`, ''] : []),
    ...exchangeLines,
    // LIN-4495 (decision 7a): the hand-off protocol, once, for every run-bearing stage. A row with no run files no
    // records, and says so, so no agent reads an empty protocol as an open door.
    ...(passId ? [HANDOFF_BLOCK, ''] : [RUNLESS_HANDOFF_LINE, '']),
    `Full endpoint catalog: GET ${apiBase}/api/proxy/instructions`,
    '',
    endpointHints,
    '',
    // LIN-4680: the one standing sentence (lib/records/words.js) that frames tracker text as others' writing. It sits
    // here, once, because this block ends every dispatched prompt and is not a budgeted surface; template bodies only
    // carry the text it frames.
    UNTRUSTED_TEXT,
    '',
    closing,
    ''
  ].join('\n');
}

/**
 * Mint a single-use bootstrap token for a dispatch (LIN-1429). Extracted out of
 * attachProxyContext so credential provisioning is a prompt-free decision that
 * other callers (e.g. a follow-up dispatch that needs a token but not the prose
 * block) can invoke without also composing prompt text — see LIN-1429's
 * plan of record for the full rationale.
 *
 * HARNESS BRANCH (LIN-1155). When the RESOLVED `harness` takes its token as a
 * field (shouldUseMcpTokenField: claude-code, codex), failure to mint FAILS CLOSED (LIN-1175): the token
 * can only reach the session via this out-of-band return value, so silently
 * returning `null` would launch a credential-less session. Every
 * other harness (incl. null/default, opencode) degrades gracefully: an absent
 * token just returns `null`.
 *
 * `proxyTokenStore` is passed in (not imported) because it is instantiated in
 * server.js and handed to each route factory — a lib module cannot close over it.
 * `label` is threaded per-site (a characterized behavior: feedback-route tests
 * assert the per-site label on the createToken call).
 *
 * @param {Object} params
 * @param {Object} params.proxyTokenStore - Factory-scoped proxy token store (may be null)
 * @param {string} params.urlKey - Workspace url key the token is scoped to
 * @param {string} params.baseUrl - e.g. https://host (falsy → prose: null; field-token harness: throws)
 * @param {string} [params.label] - Per-site token label (default 'dispatch-bootstrap')
 * @param {string|null} [params.harness] - RESOLVED execution harness; gates the fail-closed branch
 * @param {string|null} [params.createdBy] - Dispatching owner stamp (LIN-1376)
 * @param {string|null} [params.writes] - LIN-4468: the stage's write allowance, stamped on the token
 *   when restricted (`dispatchMintOptions`, which also stamps origin and run); absent or `work` adds no stamp
 * @param {string|null} [params.writesTarget] - LIN-4468: the one ticket a restricted stamp may write to
 * @returns {Promise<string|null>} The minted bootstrap token, or null on graceful
 *   (prose harness) degradation
 * @throws {Error} FAIL CLOSED (LIN-1175): in MCP mode (a field-token harness: claude-code, codex)
 *   any inability to mint — no store/baseUrl, mint returns no token, or mint
 *   throws — throws instead of returning null, so the dispatch is refused rather
 *   than launching a credential-less session. Prose mode never throws.
 */
export async function provisionBootstrapToken({
  proxyTokenStore,
  urlKey,
  baseUrl,
  label = 'dispatch-bootstrap',
  harness = null,
  createdBy = null,
  // LIN-3138 (LIN-3134 Decisions 3, 4): the declared-mint branch. Empty
  // `declaredGrants` keeps the existing path byte-for-byte; `workspaceId` and
  // `declaredSite` are then never read.
  declaredGrants = [],
  grantOwnerAccountId = null,
  workspaceId = null,
  declaredSite = null,
  // LIN-4468: the stage's write allowance and its one ticket, stamped on the minted token. Absent is
  // unstamped (unrestricted): a caller that passes no stage says so, and is listed in the mint sweep.
  writes = null,
  writesTarget = null,
  // LIN-4492: the row's run (lib/run-identity.js), stamped on the minted token with origin `dispatch`. Null
  // for a row that starts no run; the token then carries origin without a run, which `writerOf` (lib/run-lineage.js) refuses in the records routes (routes/proxy-records.js, LIN-4493).
  passId = null
}) {
  // FAIL CLOSED for out-of-band (MCP) delivery (LIN-1175). When the resolved
  // harness takes its token as a field (claude-code, codex) the token is stripped from
  // the prompt and can ONLY reach the session via the structured `bootstrapToken` field —
  // there is no in-prompt fallback. So if the token cannot be established, we must
  // NOT silently return null: that launches a credential-less session
  // whose prompt still claims a token was "supplied alongside" it (the LIN-1175
  // dead-session bug). We throw instead, so the dispatch is refused upstream
  // (createDispatchItem propagates the throw BEFORE addItem; every call site
  // either surfaces the error to its caller or — for a best-effort feedback
  // side-effect — swallows it and simply skips the dispatch). Prose mode
  // (opencode, null) keeps the historical graceful degradation: an absent token
  // there just means no proxy access and the prompt never claims otherwise, so a
  // no-op is honest.
  const useMcp = shouldUseMcpTokenField(harness);
  // The fail-closed error carries the `proxyAttachFailed` flag — the same
  // cross-route convention dispatch.js already uses (LIN-1162) — so every route's
  // catch maps it to a transient 503 ("proxy token could not be created, retry")
  // uniformly, rather than a generic 500.
  const failClosed = (reason) => {
    const err = new Error(
      `attachProxyContext: cannot attach an out-of-band bootstrap token for a ` +
      `${String(harness).trim().toLowerCase()} dispatch (${reason}). Refusing to dispatch a credential-less ` +
      `session (LIN-1175).`
    );
    err.proxyAttachFailed = true;
    return err;
  };
  const missing = (reason) => {
    if (useMcp) throw failClosed(reason);
    return null;
  };

  // ── Declared branch (LIN-3138). Live: `lib/dispatch-entrance.js` and
  // `routes/workspace-api-feedback.js` pass a non-empty `declaredGrants`.
  // Validation runs BEFORE any store/baseUrl
  // check or mint (Decision 3), and a declared mint NEVER degrades to
  // grant-less — in prose or MCP mode alike.
  //
  // Only `undefined`/`[]` are the plain path (the default `[]` covers an omitted
  // or explicitly-undefined arg). Anything else that is NOT a non-empty array is
  // refused pre-mint: a corrupt `declaredGrants` (a string, `null`, an object)
  // must not fall through to a plain `createToken`, which Decision 3 relies on
  // ("a `null` would fail on `.length`"). Centralised here, so
  // `attachProxyContext` inherits it (it awaits this function first).
  if (!Array.isArray(declaredGrants)) {
    logResumeRecordCorrupt(urlKey, 'INVALID_GRANTS');
    throw declaredMintRefusal('INVALID_GRANTS', 400);
  }
  if (declaredGrants.length > 0) {
    if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
      logResumeRecordCorrupt(urlKey, 'INVALID_GRANTS');
      throw declaredMintRefusal('INVALID_GRANTS', 400);
    }
    if (typeof declaredSite !== 'string' || declaredSite.trim() === '') {
      logResumeRecordCorrupt(urlKey, 'INVALID_GRANTS');
      throw declaredMintRefusal('INVALID_GRANTS', 400);
    }
    if (typeof grantOwnerAccountId !== 'string' || grantOwnerAccountId.trim() === '') {
      logResumeRecordCorrupt(urlKey, 'GRANT_OWNERLESS');
      throw declaredMintRefusal('GRANT_OWNERLESS', 503);
    }
    if (!proxyTokenStore || !baseUrl || typeof proxyTokenStore.mintGrantBootstrap !== 'function') {
      throw failClosed('proxy token store or baseUrl unavailable');
    }

    let minted;
    try {
      minted = await proxyTokenStore.mintGrantBootstrap({
        urlKey,
        workspaceId,
        ownerAccountId: grantOwnerAccountId,
        grants: declaredGrants,
        label,
        profile: 'worker',
        ...dispatchMintOptions({ writes, writesTarget, passId })
      });
    } catch (err) {
      if (err && typeof err.code === 'string') {
        // A coded refusal is rethrown UNCHANGED (never wrapped by failClosed),
        // with `proxyAttachFailed` set only when it is retryable so every site's
        // existing transient mapping applies.
        if (err.retryable === true) err.proxyAttachFailed = true;
        throw err;
      }
      // NB3: an uncoded throw from the mint (e.g. an insert failure) is wrapped
      // by failClosed — `proxyAttachFailed` + a 503 at the route, prose and MCP
      // alike, so a declared mint never degrades to grant-less.
      throw failClosed(`declared token mint failed: ${err.message}`);
    }
    if (!minted?.token) throw failClosed('declared token mint returned no token');

    return {
      token: minted.token,
      grantDeclaration: {
        grants: declaredGrants,
        ownerAccountId: grantOwnerAccountId,
        workspaceId: minted.workspaceId,
        profile: 'worker',
        site: declaredSite,
        declaredAt: new Date().toISOString()
      }
    };
  }

  if (!proxyTokenStore || !baseUrl) return missing('proxy token store or baseUrl unavailable');

  // LIN-1448 — ownerless mints. A bootstrap with no `createdBy` cannot resolve a
  // workspace credential (LIN-1366's fail-closed null-owner guard), and the
  // defect is INHERITED: the exchange copies the null, and a worker holding the
  // exchanged token mints its children ownerless too. That is how two bad mints
  // halted four autopilot trees on 2026-07-25 (LIN-1576). This function is the
  // choke point for the DISPATCHED mints — including the
  // ownerless-worker-mints-a-child case (routes/proxy.js's kickoff seam, which
  // threads `req.proxyCreatedBy || null`).
  //
  // The guarantee is now STRUCTURAL, not a per-site convention (LIN-1582). This
  // function is one of several bootstrap mint sites, and the ones that do not
  // route through it — `routes/collective.js`'s prose-harness branch, the
  // session-auth `POST .../api/proxy/tokens`, and the test-only
  // `/test/create-proxy-token` — used to call `createToken({ kind: 'bootstrap' })`
  // directly and escape the switch entirely. LIN-1582 closed that two ways:
  // `ProxyTokenStore.createToken` itself now refuses an ownerless bootstrap when
  // the lane is off (so a future direct mint cannot reopen the gap by forgetting
  // a gate), and the two production sites additionally refuse at the call site so
  // the policy surfaces as a 503 / a dropped best-effort block rather than a raw
  // store throw. With the lane off, ownerless inheritance is therefore impossible,
  // not merely unused.
  //
  // Gated on the LIN-1447 compat switch, and the ordering is deliberate. While
  // the compat lane is on, ownerless tokens are a SUPPORTED population (the host
  // runner is one), so refusing their mints here would half-remove that lane
  // through a side door — the "part 2 before part 1" LIN-1448 explicitly forbids.
  // Compat on: mint, but say so, so the population is countable while it drains.
  // Compat off: refuse, so a dispatched session can no longer inherit an
  // ownerless token. Either way an OWNER-STAMPED mint is untouched and silent.
  //
  // This refusal stays here even though the store now backstops it (LIN-1582):
  // refusing before the call is what lets each site report the policy in its own
  // idiom — this one's `missing()` fails closed for a field-token harness and degrades to
  // null for a prose harness — instead of every caller having to catch and
  // reinterpret a store throw. The store's guard therefore only ever fires for a
  // site nobody has gated, so the two never double-log.
  if (!createdBy) {
    if (!ownerlessCompatEnabled()) {
      return missing('the dispatching caller has no owner — an ownerless token cannot resolve a workspace credential (LIN-1448)');
    }
    console.warn(
      `Bootstrap mint with no owner (label=${label} urlKey=${urlKey}): the minted token, ` +
      `and anything it is exchanged for, cannot resolve a workspace credential (LIN-1448)`
    );
  }

  let minted;
  try {
    minted = await proxyTokenStore.createToken(urlKey, {
      kind: 'bootstrap',
      scope: READ_WRITE,
      label,
      ttl: BOOTSTRAP_TOKEN_TTL_SECONDS,
      // LIN-1376: stamp the dispatching owner so the exchanged working token
      // resolves under LIN-1366's owner-scoped Linear-token selection. Without
      // this the bootstrap (and the token the exchange inherits from it) is
      // createdBy:null, which the null-owner guard fails closed → every
      // dispatched session hits WORKSPACE_NOT_CONNECTED.
      createdBy,
      // LIN-4468: the stage's allowance, stamped on the bootstrap; the exchange copies it to the working token.
      // LIN-4492: origin `dispatch` and the row's run, the same way.
      ...dispatchMintOptions({ writes, writesTarget, passId })
    });
  } catch (err) {
    if (useMcp) throw failClosed(`token mint failed: ${err.message}`);
    console.error(`Proxy context bootstrap mint failed (${label}):`, err.message);
    return null;
  }
  if (!minted?.token) return missing('token mint returned no token');

  return minted.token;
}

/**
 * Mint a single-use bootstrap token and append the proxy-context block to a
 * dispatched prompt (LIN-1157). Consolidates the six inline "mint bootstrap →
 * append preamble" sequences that previously lived at four sites in
 * routes/proxy.js (via the private mintHandoffBootstrap helper) and two in
 * routes/workspace-api.js (inline createToken + try/catch; that feedback-triage
 * code now lives in routes/workspace-api-feedback.js). Same token args
 * (kind:'bootstrap', scope:'readWrite', ttl: BOOTSTRAP_TOKEN_TTL_SECONDS), and the
 * same graceful degradation — if the store is absent, baseUrl is missing, minting
 * throws, or no token comes back, the original prompt is returned unchanged and
 * dispatch proceeds.
 *
 * HARNESS BRANCH (LIN-1155). When the RESOLVED `harness` takes its token as a field
 * (shouldUseMcpTokenField: claude-code, codex), the appended block carries NO token/curl (mcp mode)
 * and the minted bootstrap is returned as `bootstrapToken` so the call site can
 * put it on the dispatch item — the token travels out-of-band, not in prompt
 * text. For every other harness (incl. null/default, opencode) the block is the
 * historical prose with the token embedded and `bootstrapToken` is null — the
 * prompt is byte-identical to before, which is why the existing prose tests stay
 * green. Callers MUST resolve harness BEFORE calling this (5 of 6 sites had to
 * hoist their resolveDispatchDefaults block above the append).
 *
 * Provisioning (the mint, LIN-1175 fail-closed included) now lives in
 * `provisionBootstrapToken` (LIN-1429); this wrapper composes it with prompt
 * shaping only — its own signature and fresh-dispatch output are unchanged.
 *
 * @param {Object} params
 * @param {Object} params.proxyTokenStore - Factory-scoped proxy token store (may be null)
 * @param {string} params.urlKey - Workspace url key the token is scoped to
 * @param {string} params.baseUrl - e.g. https://host (falsy → prose: unchanged; field-token harness: throws)
 * @param {string} [params.issueIdentifier] - e.g. "LIN-42" (null → generic discovery endpoints)
 * @param {string} params.prompt - Base prompt to append the block to
 * @param {string} [params.label] - Per-site token label (default 'dispatch-bootstrap')
 * @param {string|null} [params.harness] - RESOLVED execution harness; gates the MCP branch
 * @param {string|null} [params.providerDisplayName=null] - The resolved provider's declared
 *   display name (LIN-2354), threaded straight through to {@link buildProxyContextPreamble}.
 *   Omit/`null` when the caller has not resolved a declared identity — never pass a
 *   legacy-fallback name.
 * @param {Object|null} [params.providerUi=null] - The resolved provider's `ui` capability
 *   summary (LIN-2804), threaded straight through to {@link buildProxyContextPreamble}.
 *   Omit/`null` when the caller has not resolved one — the endpoint hints then default to
 *   full-capability, the historical behavior.
 * @param {string|null} [params.writes=null] - The stage's resolved `writes` (LIN-4253), threaded to
 *   {@link buildProxyContextPreamble}. Each non-`work` value gets its own block; omitted/`null` (a
 *   caller with no template) is the historical block. Refused before the mint when unknown.
 * @returns {Promise<{prompt: string, bootstrapToken: string|null}>} The (possibly appended)
 *   prompt and, for the field-token branch only, the minted bootstrap to carry as a field
 * @throws {Error} FAIL CLOSED (LIN-1175): in MCP mode (a field-token harness: claude-code, codex)
 *   any inability to attach a token — no store/baseUrl, mint returns no token, or
 *   mint throws — throws instead of returning the prompt unchanged, so the dispatch
 *   is refused rather than launching a credential-less session. Prose mode never throws.
 */
export async function attachProxyContext({
  proxyTokenStore,
  urlKey,
  baseUrl,
  issueIdentifier = null,
  prompt,
  label = 'dispatch-bootstrap',
  harness = null,
  createdBy = null,
  providerDisplayName = null,
  providerUi = null,
  // LIN-3138 (Decision 4): declared params, forwarded to the mint. Empty
  // `declaredGrants` keeps today's exact return shape (`{prompt, bootstrapToken}`).
  declaredGrants = [],
  grantOwnerAccountId = null,
  workspaceId = null,
  declaredSite = null,
  // LIN-4253: the stage's declared write mode (lib/stage-writes.js). Any non-`work` value changes the
  // block, and since LIN-4468 a restricted value is stamped on the minted token too, with
  // `issueIdentifier` as its one ticket. Null for every caller with no template.
  writes = null,
  // LIN-4492: the row's run, forwarded to the mint and named in the block ("Your pass: <id>").
  passId = null
}) {
  // Validated before the mint, so an unknown value refuses without spending a token.
  const writesValue = resolveWrites(writes);
  const useMcp = shouldUseMcpTokenField(harness);
  const declared = Array.isArray(declaredGrants) && declaredGrants.length > 0;
  const minted = await provisionBootstrapToken({
    proxyTokenStore, urlKey, baseUrl, label, harness, createdBy,
    declaredGrants, grantOwnerAccountId, workspaceId, declaredSite,
    // LIN-4468: the resolved stage writes, and the ticket the stage's task names as its one target.
    writes: writesValue,
    writesTarget: issueIdentifier,
    passId
  });
  // The empty path returns `string|null`; the declared path returns
  // `{ token, grantDeclaration }` (Decision 6).
  const token = declared ? minted.token : minted;
  // Prose-only: in MCP mode every non-token outcome threw inside provisioning
  // (LIN-1175), so this branch is unreachable there — fail-closed is preserved
  // by construction, not by a second check.
  if (!token) {
    return declared
      ? { prompt, bootstrapToken: null, grantDeclaration: minted.grantDeclaration ?? null }
      : { prompt, bootstrapToken: null };
  }

  const block = buildProxyContextPreamble({
    baseUrl,
    token,
    issueIdentifier,
    tokenDelivery: useMcp ? 'mcp' : 'prose',
    providerDisplayName,
    providerUi,
    writes: writesValue,
    passId
  });
  // Prose path: token lives in the block, so it must NOT also become a field
  // (no new exposure). MCP path: token is stripped from the block and handed
  // back for the call site to put on the dispatch item. Do not collapse this to
  // always-returning-the-token — one credential, one channel (a security
  // property, not a style choice).
  const result = { prompt: prompt + block, bootstrapToken: useMcp ? token : null };
  // A declared attach adds the record; the empty path's key set is unchanged
  // (Decision 6).
  if (declared) result.grantDeclaration = minted.grantDeclaration;
  return result;
}

/**
 * The one shared declared-or-plain resume helper (LIN-3138 / LIN-3134 Decision
 * 2, 3, 7's helper attach mode, 10). Called by `lib/dispatch-entrance.js`,
 * `lib/follow-up-dispatch.js`, `lib/wake-credential.js`, `lib/chat-tools.js` and
 * `routes/dispatch.js` when a follow-up resumes a parent's credential.
 *
 * Resolves the parent's persisted record, then either mints through the S2
 * declared branch from the RECORDED owner/workspace/grants/site, or takes
 * today's exact plain calls. Returns a uniform
 * `{ prompt, bootstrapToken, grantDeclaration }`.
 *
 * @param {Object} params
 * @param {Object|null} params.proxyTokenStore
 * @param {Object} [params.dispatchStore] - Required only when a lookup is needed
 *   (i.e. `grantDeclaration === undefined` and `followUpTo` is set).
 * @param {string} params.urlKey
 * @param {string} params.baseUrl
 * @param {string} [params.label='dispatch-bootstrap']
 * @param {string|null} [params.harness]
 * @param {string|null} [params.followUpTo]
 * @param {string|null} [params.createdBy] - The poster/launch owner; NEVER the
 *   mint owner on the declared branch (the recorded owner is).
 * @param {string} params.prompt
 * @param {boolean} [params.mint=true]
 * @param {Object|null} [params.attach=null] - `{issueIdentifier, prompt,
 *   providerDisplayName, providerUi, writes}` for the four attach branches. `writes` (LIN-4251) is
 *   the follow-up's stage `writes`, forwarded to attachProxyContext; absent is `work`.
 * @param {Object|null|undefined} [params.grantDeclaration] - Tri-state sentinel:
 *   `undefined` = look up; `null` = already read, none; object = use it.
 * @param {string|null} [params.writes] - LIN-4468: the write allowance for a mint with no attach
 *   (an attach carries its own in `attach.writes`); the follow-up's own kind, never its parent's
 * @param {string|null} [params.writesTarget] - LIN-4468: that mint's one ticket
 * @returns {Promise<{prompt: string, bootstrapToken: string|null, grantDeclaration: Object|null}>}
 */
export async function provisionResumeCredential({
  proxyTokenStore,
  dispatchStore,
  urlKey,
  baseUrl,
  label = 'dispatch-bootstrap',
  harness = null,
  followUpTo = null,
  createdBy = null,
  prompt,
  mint = true,
  attach = null,
  grantDeclaration,
  // LIN-4468: the write allowance and ticket for a mint with no attach (attach carries its own).
  writes = null,
  writesTarget = null,
  // LIN-4492: the run the credential is minted for: the row's own (a stage row), the resumed run (a custom
  // resume), or null. Forwarded to every mint this helper makes (lib/run-identity.js).
  passId = null
}) {
  // ── Step 1: resolve the record (Decision 2 tri-state; Decision 10 lookup).
  let record = null;
  if (grantDeclaration !== undefined) {
    record = grantDeclaration;
  } else if (followUpTo !== null && followUpTo !== undefined) {
    if (!dispatchStore || typeof dispatchStore.getGrantDeclaration !== 'function') {
      // A lookup is needed but the store cannot serve it: a programming error,
      // never a silent plain (Decision 2).
      throw new Error('provisionResumeCredential requires dispatchStore.getGrantDeclaration when followUpTo is set');
    }
    let lookup;
    try {
      lookup = await dispatchStore.getGrantDeclaration(urlKey, followUpTo);
    } catch (err) {
      // Decision 10 helper mapping: a read fault is the TRANSIENT class, not a
      // plain resume. The store already logged the read error (and, for a
      // double miss, the miss) — do NOT log either a second time here.
      const refusal = new Error('declaration lookup unavailable');
      refusal.code = 'OWNER_CHECK_UNAVAILABLE';
      refusal.status = 503;
      refusal.retryable = true;
      refusal.proxyAttachFailed = true;
      // LIN-3805: keep the fault so the lane's store-fault rule answers the uniform
      // DISPATCH_STORE_UNAVAILABLE envelope; code/status/retryable above are unchanged.
      refusal.cause = err;
      throw refusal;
    }
    record = lookup && lookup.state === 'record' ? lookup.record : null;
  }

  const attachPrompt = attach ? (attach.prompt ?? prompt) : prompt;

  // ── Step 2: no record → today's exact calls, byte-identical.
  if (record == null) {
    if (attach) {
      const attached = await attachProxyContext({
        proxyTokenStore,
        urlKey,
        baseUrl,
        issueIdentifier: attach.issueIdentifier ?? null,
        prompt: attachPrompt,
        label,
        harness,
        createdBy,
        providerDisplayName: attach.providerDisplayName ?? null,
        providerUi: attach.providerUi ?? null,
        // LIN-4251: the follow-up's stage writes (dispatch-entrance resolves it from the follow-up's kind).
        writes: attach.writes ?? null,
        passId
      });
      return { prompt: attached.prompt, bootstrapToken: attached.bootstrapToken, grantDeclaration: null };
    }
    if (!mint) return { prompt, bootstrapToken: null, grantDeclaration: null };
    const bootstrapToken = await provisionBootstrapToken({ proxyTokenStore, urlKey, baseUrl, label, harness, createdBy, writes, writesTarget, passId });
    return { prompt, bootstrapToken, grantDeclaration: null };
  }

  // ── Step 3: record present → declared branch from the RECORDED authority.
  // Only validate when a mint will actually happen (Decision 3): with
  // `mint:false` and no attach the record is returned unchanged.
  if (attach || mint) {
    validateDeclaredRecord(record, urlKey);

    if (attach) {
      const attached = await attachProxyContext({
        proxyTokenStore,
        urlKey,
        baseUrl,
        issueIdentifier: attach.issueIdentifier ?? null,
        prompt: attachPrompt,
        label,
        harness,
        // `createdBy` is ignored on the declared branch — the recorded owner is
        // the authority, never the poster/launch owner.
        createdBy,
        providerDisplayName: attach.providerDisplayName ?? null,
        providerUi: attach.providerUi ?? null,
        declaredGrants: record.grants,
        grantOwnerAccountId: record.ownerAccountId,
        workspaceId: record.workspaceId,
        declaredSite: record.site,
        writes: attach.writes ?? null,
        passId
      });
      return { prompt: attached.prompt, bootstrapToken: attached.bootstrapToken, grantDeclaration: record };
    }

    const minted = await provisionBootstrapToken({
      proxyTokenStore, urlKey, baseUrl, label, harness, createdBy,
      declaredGrants: record.grants,
      grantOwnerAccountId: record.ownerAccountId,
      workspaceId: record.workspaceId,
      declaredSite: record.site,
      writes,
      writesTarget,
      passId
    });
    return { prompt, bootstrapToken: minted.token, grantDeclaration: record };
  }

  return { prompt, bootstrapToken: null, grantDeclaration: record };
}
