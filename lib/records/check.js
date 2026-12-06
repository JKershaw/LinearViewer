// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4493 (layer design §3.3): what a records write checks. Shape only, so a malformed record cannot
 * enter: the kind is declared; every field belongs to it and has its type; a verdict's outcome is in its
 * set; a task's `asked` is changed only by a person (LIN-4760); a hand-off (finding, question) has a `to` that is a
 * reader Harbour can brief; every link resolves; a verdict has an `on`; a decision holds an answer, the person's
 * words, or both, each within its limit (LIN-4530); an end is one of the kind's ends, with a reason.
 * One check is not shape (LIN-4416): a verdict whose judgement is a stage kind is added, revised or linked only by
 * that stage (`ctx.by`, verdictWriterProblems). Nor is a second (LIN-4550): only a person ends a question `dismissed`
 * (`ctx.by`, dismissedWriterProblems). Nor a third (LIN-4760): only a person replaces a task's `asked`
 * (`ctx.by`, askedWriterProblems).
 *
 * Pure. It touches no store and no tracker: the caller supplies `ctx`, which answers the lookups.
 *
 * `ctx` (all optional where noted; a missing answer is a refusal, never a pass):
 *   resolve(ref)       -> {id, kind} for a record or task reference (a task id, or a ticket id the caller
 *                         has already matched or will create), or null when nothing answers to `ref`.
 *                         Ticket refusals (closed) come back as {problem}.
 *   currentVersion(id) -> the current version number of record `id`, or null.
 *   versionExists(id, v) -> whether `id` has a version `v`.
 *   addressees         -> {stages: string[], people: [{accountId, name}]}: what `to` may name. `stages`
 *                         is STAGE_KINDS' keys (read by the caller, never copied here).
 *   by                 -> the writer (a stage kind, `person:<account>`, `harbour`, ...), from the caller's credential.
 *                         A verdict's judge is checked against it (verdictWriterProblems, LIN-4416), and so is who may end
 *                         a question `dismissed` (dismissedWriterProblems, LIN-4550).
 *
 * Problems are {field, message, works?}: `works` lists the names that would be accepted, when the field
 * named a reader. A refusal carries every problem at once (api-review, integration §2).
 */
import { readFileSync } from 'node:fs';
import { canonicalChangeRef } from './change-ref.js';

export const KINDS = JSON.parse(readFileSync(new URL('./kinds.json', import.meta.url), 'utf8'));

/**
 * LIN-4503 (P3): who a plan is addressed to. One session builds it (`implementation`), or it needs several (`breakdown`,
 * which writes its pieces to `implementation`). The records route refuses a stage's plan addressed to anything else
 * (routes/proxy-records.js); the pipeline itself does not, so a plan imported from history keeps the addressee it had.
 * No new field: the addressee is the session fit.
 */
export const PLAN_ADDRESSEES = Object.freeze(['implementation', 'breakdown']);

/** The refusal for a plan addressed to `to` (undefined when none was given), naming both addressees that work. */
export const planAddresseeProblem = (to) => ({
  field: 'to',
  message: `a plan is addressed to implementation (one session builds it) or breakdown (it needs several sessions); ${to === undefined ? 'none was given' : `'${to}' is neither`}`,
  works: [...PLAN_ADDRESSEES]
});

/** The kinds a caller may write. `run` is Harbour's: a run opens when its dispatch row is taken. */
export function writableKinds() {
  return Object.keys(KINDS.kinds).filter((k) => !KINDS.kinds[k].harbourOnly);
}

/**
 * LIN-4416: is `kind` a judgement, i.e. a key of KINDS.outcomes (the verdict sets)? The one question the verdict-writer
 * rule (below) and the proxy dispatch lane's judging-run refusal (lib/dispatch-entrance.js `judgingRun`) both ask, so
 * nothing else names a judging kind: there is no list, map or set of them anywhere.
 */
export function judgesAs(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS.outcomes, kind);
}

const TYPE_WORDS = { string: 'a string', number: 'a number', list: 'a list of strings', scope: "a task id or 'project'" };
const LINK_TYPES = Object.keys(KINDS.links);
const pinnedRef = (id, v) => `${id}@${v}`;

/** Split `id` or `id@v`. */
export function splitRef(ref) {
  const at = String(ref).indexOf('@');
  if (at < 0) return { id: String(ref), v: undefined };
  const v = Number(String(ref).slice(at + 1));
  return { id: String(ref).slice(0, at), v: Number.isInteger(v) ? v : NaN };
}

function typeOk(type, value, ctx) {
  if (type === 'string') return typeof value === 'string' && value.length > 0;
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'list') return Array.isArray(value) && value.every((x) => typeof x === 'string');
  if (type === 'scope') return value === KINDS.addressees.project ? true : typeof value === 'string' && ctx.resolve(value)?.kind === 'task';
  return false;
}

function misplacedField(key, kind) {
  const owners = Object.keys(KINDS.kinds).filter((k) => KINDS.kinds[k].fields[key]);
  if (LINK_TYPES.includes(key)) return `'${key}' is a link: put it beside the fields or under links`;
  if (['in', 'to'].includes(key)) return `'${key}' is not a field of ${kind}`;
  if (owners.length) return `'${key}' does not belong to ${kind}; it belongs to ${owners.join(', ')}`;
  return `'${key}' is not a field of ${kind}; its fields are: ${Object.keys(KINDS.kinds[kind].fields).join(', ')}`;
}

/**
 * `to` names what Harbour can brief: the project, the leftover step, a stage kind, a person (`person:<accountId>`,
 * or the name the workspace shows them), or a task (its id or ticket id). Anything else is refused, naming them.
 * @returns {{value: string} | {problem: object}}
 */
export function resolveTo(raw, ctx) {
  const names = [KINDS.addressees.project, KINDS.addressees.leftover, ...(ctx.addressees?.stages || [])];
  const people = ctx.addressees?.people || [];
  const works = [...names, ...people.map((p) => p.name), 'a task (LIN-n or its task id)'];
  if (typeof raw !== 'string' || !raw.trim()) return { problem: { field: 'to', message: "'to' must name a reader", works } };
  const text = raw.trim();
  if (text === KINDS.addressees.project || text === KINDS.addressees.leftover || (ctx.addressees?.stages || []).includes(text)) return { value: text };
  if (text.startsWith(PERSON_PREFIX)) {
    const accountId = text.slice(PERSON_PREFIX.length);
    return people.some((p) => p.accountId === accountId)
      ? { value: text }
      : { problem: { field: 'to', message: `'${text}' is not a person in this workspace`, works } };
  }
  const named = people.filter((p) => p.name.toLowerCase() === text.toLowerCase());
  if (named.length === 1) return { value: `person:${named[0].accountId}` };
  if (named.length > 1) return { problem: { field: 'to', message: `'${text}' names more than one person; send person:<accountId>`, works } };
  const hit = ctx.resolve(text);
  if (hit?.problem) return { problem: { field: 'to', message: hit.problem, works } };
  if (hit?.kind === 'task') return { value: hit.id };
  return { problem: { field: 'to', message: `'${text}' is not a reader Harbour can brief`, works } };
}

/**
 * LIN-4515: a change's `ref` is its pull request's URL. Prose after the URL (a branch name, walk 8) is dropped, so the
 * stored ref and its key are the bare URL; a ref that names no PR is refused, since the refresh could not read it and a
 * landing could not match it. Mutates `fields` in place, so the caller's checks and changes see the normal form.
 *
 * LIN-4515 (beat 4): a revise that names the ref already stored (`storedRef`) passes unchecked. A change written before
 * this rule (a legacy ref that is not a PR URL) can then be revised, refreshed or ended without a 422; only a ref being
 * written or changed is validated.
 */
function normaliseChangeRef(kind, fields, problems, storedRef = undefined) {
  if (kind !== 'change' || fields.ref === undefined || fields.ref === null) return;
  if (storedRef !== undefined && fields.ref === storedRef) return;
  const canonical = canonicalChangeRef(fields.ref);
  if (canonical) fields.ref = canonical;
  else problems.push({ field: 'ref', message: "a change's ref is its pull request's URL (https://github.com/<owner>/<repo>/pull/<number>)", works: ['https://github.com/<owner>/<repo>/pull/<number>'] });
}

/**
 * LIN-4530: a value written now is checked against its kind's limit (KINDS.limits, by kind and field): over it, the
 * write is refused naming the limit, never truncated. Any kind may carry limits; only `decision` does today.
 */
function limitProblems(kind, written, problems) {
  for (const [key, max] of Object.entries(KINDS.limits?.[kind] || {})) {
    const value = written[key];
    if (typeof value === 'string' && value.length > max) {
      problems.push({ field: key, message: `'${key}' of ${kind} is ${value.length} characters; the limit is ${max}. It is stored whole or refused, never cut` });
    }
  }
}

/**
 * LIN-4530 (LIN-4529 plan D1): a decision holds its chosen option (`answer`), the person's own words (`words`), or both,
 * and at least one must carry text (blank does not count). Presence reads the fields as they will stand (`merged`), so
 * a revise cannot clear both.
 */
function decisionProblems(kind, merged, problems) {
  if (kind !== 'decision') return;
  const has = (key) => typeof merged[key] === 'string' && merged[key].trim().length > 0;
  if (!has('answer') && !has('words')) {
    problems.push({ field: 'words', message: "a decision holds its answer (the option chosen), the person's own words, or both; neither was given", works: ['answer', 'words'] });
  }
}

/**
 * LIN-4416 rule 1: a verdict whose judgement is a stage kind is written (added, revised, linked) only by that stage, so
 * the merge/Done gate, which reads verdicts, cannot be handed an Approve by any other run, a person or Harbour. A person's
 * override is a decision, not a verdict. The judge of a judgement is the stage of the same name, read from data that
 * already exists (`judgesAs`, and the stage kinds in `ctx.addressees.stages`); a judgement no stage is named for
 * (adversarial-read) has no judge to name, so the rule says nothing about it. That is the absence of a judge, not an
 * exception. `merged` is the verdict as it will stand, so a revise cannot move a verdict onto a judgement its writer
 * cannot judge.
 *
 * A writer built without the stage kinds cannot tell which judgements have a judge, so it may write no verdict at all:
 * the module's rule, "a missing answer is a refusal, never a pass". Ending a verdict is not checked here (LIN-4416 left it,
 * finding-8b1bfbb5).
 */
function verdictWriterProblems(kind, merged, ctx, problems) {
  if (kind !== 'verdict' || !judgesAs(merged.judgement)) return;
  const stages = ctx.addressees?.stages;
  if (!Array.isArray(stages) || !stages.length) {
    problems.push({ field: 'judgement', message: 'this writer was built without the stage kinds, so it cannot tell who judges a verdict; it writes no verdict', works: [] });
    return;
  }
  const judge = merged.judgement;
  if (!stages.includes(judge) || ctx.by === judge) return;
  problems.push({ field: 'judgement', message: `a ${judge} verdict is written only by the ${judge} stage; this writer is ${ctx.by ? `'${ctx.by}'` : 'unnamed'}. A person's ruling is a decision record`, works: [judge] });
}

/**
 * LIN-4550: a question ends `dismissed` only by a person (`ctx.by` is `person:<account>`): it is a person setting the ask
 * aside, and the escalation readers book it as a false escalation (lib/records/question-facts.js questionOutcomeOf). An agent
 * (a run's own credential), Harbour, or a writer that names no one is refused, told the end an agent writes instead: its
 * own question taken back is `withdrawn`. The writer comes from the caller's credential, as for a verdict (LIN-4416).
 */
/** The end word a person's dismissal writes; lib/records/question-facts.js re-exports it, so the word has one owner. */
export const DISMISSED_END = 'dismissed';
const PERSON_PREFIX = 'person:';
/** The one test that a write's writer is a person (`person:<account>`, an account named): the dismissed end and `asked`. */
const isPersonWriter = (ctx) => typeof ctx.by === 'string' && ctx.by.startsWith(PERSON_PREFIX) && ctx.by.length > PERSON_PREFIX.length;
function dismissedWriterProblems(prev, state, ctx, problems) {
  if (prev.kind !== 'question' || state !== DISMISSED_END) return;
  if (isPersonWriter(ctx)) return;
  problems.push({
    field: 'state',
    message: `only a person ends a question dismissed; this writer is ${ctx.by ? `'${ctx.by}'` : 'unnamed'}. An agent takes its own question back by ending it withdrawn`,
    works: ['withdrawn'],
  });
}

/**
 * LIN-4760: a task's `asked` is the request as filed, and a person may replace it when the ask has changed (a
 * description rewritten after filing). The records are versioned, so the filed words stay as an earlier version and
 * every reader of the current version (the brief's part 1, `askedForTickets`) sees the replacement with no change of
 * its own. A stage, `harbour` or an unnamed writer cannot: a run must never rewrite what it was asked. The new words
 * are a non-empty string, so no brief shows an empty ask; removing it (null) is refused. Unchanged words are a no-op.
 */
function askedWriterProblems(prev, fields, ctx, problems) {
  if (prev.kind !== 'task' || fields.asked === undefined || fields.asked === prev.fields?.asked) return;
  if (!isPersonWriter(ctx)) {
    problems.push({ field: 'asked', message: `only a person replaces a task's asked; this writer is ${ctx.by ? `'${ctx.by}'` : 'unnamed'}. Ask the person to replace it, or write a finding` });
    return;
  }
  if (typeof fields.asked !== 'string' || !fields.asked.trim()) {
    problems.push({ field: 'asked', message: "a task's asked is replaced with the words now asked; it cannot be removed or left blank" });
  }
}

/**
 * Field-level checks. `merged` is the record's fields after the write (for a revise, the current fields with
 * the given ones applied): a verdict's outcome is checked against its judgement's set as it will stand.
 */
function checkFields(kind, fields, ctx, problems, merged = fields) {
  const kd = KINDS.kinds[kind];
  for (const [key, value] of Object.entries(fields)) {
    if (!kd.fields[key]) { problems.push({ field: key, message: misplacedField(key, kind) }); continue; }
    if (value === null) continue;
    if (!typeOk(kd.fields[key], value, ctx)) {
      problems.push({ field: key, message: `'${key}' of ${kind} must be ${TYPE_WORDS[kd.fields[key]]}` });
    }
  }
  limitProblems(kind, fields, problems);
  decisionProblems(kind, merged, problems);
  if (kind === 'verdict' && merged.judgement !== undefined && merged.outcome !== undefined && typeof merged.judgement === 'string') {
    const set = KINDS.outcomes[merged.judgement];
    if (!set) problems.push({ field: 'judgement', message: `judgement must be one of: ${Object.keys(KINDS.outcomes).join(', ')}`, works: Object.keys(KINDS.outcomes) });
    else if (!set.includes(merged.outcome)) problems.push({ field: 'outcome', message: `'${merged.outcome}' is not in ${merged.judgement}'s set: ${set.join(', ')}`, works: set });
  }
}

/**
 * Normalise and check the link object `links` (`{type: id | id[]}`) for a record of `kind`. A bare `on` id
 * is pinned to the target's current version (api-review: a bare id pins to the current version).
 */
function checkLinks(kind, links, ctx, problems) {
  const out = {};
  for (const [type, raw] of Object.entries(links || {})) {
    const ld = KINDS.links[type];
    if (!ld) { problems.push({ field: type, message: `'${type}' is not a link type; link types are: ${LINK_TYPES.join(', ')}` }); continue; }
    if (ld.from && kind !== ld.from) { problems.push({ field: type, message: `'${type}' joins a ${ld.from} to a ${ld.target}; a ${kind} cannot carry it` }); continue; }
    // A list type takes one id or a list (api-review 1); a single-id type takes one id.
    const listed = ld.list && typeof raw === 'string' ? [raw] : raw;
    if (ld.list ? !(Array.isArray(listed) && listed.every((x) => typeof x === 'string')) : typeof raw !== 'string') {
      problems.push({ field: type, message: ld.list ? `'${type}' holds an id or a list of ids` : `'${type}' holds one id` });
      continue;
    }
    const refs = ld.list ? listed : [raw];
    const pinned = [];
    for (const ref of refs) {
      const { id, v } = splitRef(ref);
      if (ld.versioned && v === undefined) {
        const cur = ctx.currentVersion(id);
        if (cur === null || cur === undefined) { problems.push({ field: type, message: `'${type}': '${id}' does not resolve` }); continue; }
        pinned.push(pinnedRef(id, cur));
        continue;
      }
      if (v !== undefined && (Number.isNaN(v) || !ctx.versionExists(id, v))) { problems.push({ field: type, message: `'${type}': '${ref}' has no such version` }); continue; }
      const hit = ctx.resolve(id);
      if (hit?.problem) { problems.push({ field: type, message: hit.problem }); continue; }
      if (!hit) { problems.push({ field: type, message: `'${type}': '${id}' does not resolve` }); continue; }
      if (ld.target && hit.kind !== ld.target) { problems.push({ field: type, message: `'${type}' must point to a ${ld.target}; '${id}' is a ${hit.kind}` }); continue; }
      pinned.push(hit.id === id ? ref : hit.id + (v !== undefined ? `@${v}` : ''));
    }
    if (pinned.length) out[type] = ld.list ? pinned : pinned[0];
  }
  return out;
}

/**
 * Check a new record. `input` is the flat body without `run`/`reason` (the route strips those):
 * fields flat at the top level, plus `in`, `to`, and links either flat or under `links`.
 * @returns {{problems: object[], record?: {kind, fields, in?, to?, links, state}}}
 */
export function checkAdd(kind, input, ctx) {
  const problems = [];
  if (!KINDS.kinds[kind] || KINDS.kinds[kind].harbourOnly) {
    const names = writableKinds().join(', ');
    return { problems: [{ field: 'kind', message: `kind '${kind}' is not a kind a write may add; kinds: ${names}`, works: writableKinds() }] };
  }
  const { in: inRaw, to: toRaw, links: nestedLinks, ...rest } = input;
  const linkBody = { ...(nestedLinks || {}) };
  const fields = {};
  for (const [key, value] of Object.entries(rest)) {
    if (LINK_TYPES.includes(key)) linkBody[key] = value;
    else fields[key] = value;
  }
  for (const key of Object.keys(nestedLinks || {})) {
    if (rest[key] !== undefined) problems.push({ field: key, message: `'${key}' is given twice: beside the fields and under links` });
  }
  normaliseChangeRef(kind, fields, problems);
  checkFields(kind, fields, ctx, problems);
  verdictWriterProblems(kind, fields, ctx, problems);
  const record = { kind, fields: {}, links: {}, state: KINDS.kinds[kind].start };
  for (const [key, value] of Object.entries(fields)) if (value !== null) record.fields[key] = value;
  if (inRaw !== undefined) {
    const hit = typeof inRaw === 'string' ? ctx.resolve(inRaw) : null;
    if (hit?.problem) problems.push({ field: 'in', message: hit.problem });
    else if (!hit || hit.kind !== 'task') problems.push({ field: 'in', message: `'in' must name a task (its id or ticket id); got ${JSON.stringify(inRaw)}`, works: ['a task (LIN-n or its task id)'] });
    else record.in = hit.id;
  }
  if (toRaw !== undefined) {
    const t = resolveTo(toRaw, ctx);
    if (t.problem) problems.push(t.problem); else record.to = t.value;
  }
  if (KINDS.kinds[kind].needsTo && record.to === undefined) {
    problems.push({ field: 'to', message: `a ${kind} must have a to (who acts on it next)`, works: [KINDS.addressees.project, KINDS.addressees.leftover, ...(ctx.addressees?.stages || [])] });
  }
  record.links = checkLinks(kind, linkBody, ctx, problems);
  if (KINDS.kinds[kind].needsOn && !(record.links.on || []).length) {
    problems.push({ field: 'on', message: 'a verdict must have on: the exact version it rests on (id, or id@v)' });
  }
  return problems.length ? { problems } : { problems, record };
}

/**
 * Check a revise. `prev` is the current version. Fields given replace; `null` removes; `in`/`to` replace;
 * links add (a revise that names links adds them). A task's `asked` is changed only by a person (askedWriterProblems).
 * @returns {{problems: object[], changes?: object}}
 */
export function checkRevise(prev, input, ctx) {
  const problems = [];
  const kd = KINDS.kinds[prev.kind];
  if (!input.reason || typeof input.reason !== 'string' || !input.reason.trim()) {
    problems.push({ field: 'reason', message: 'a revise needs a reason: "reason": "..."' });
  }
  const { in: inRaw, to: toRaw, links: nestedLinks, reason, ...rest } = input;
  void reason;
  const linkBody = { ...(nestedLinks || {}) };
  const fields = {};
  for (const [key, value] of Object.entries(rest)) {
    if (LINK_TYPES.includes(key)) linkBody[key] = value;
    else fields[key] = value;
  }
  askedWriterProblems(prev, fields, ctx, problems);
  const merged = { ...prev.fields };
  for (const [k, v] of Object.entries(fields)) if (kd.fields[k]) { if (v === null) delete merged[k]; else merged[k] = v; }
  normaliseChangeRef(prev.kind, fields, problems, prev.fields?.ref);
  checkFields(prev.kind, fields, ctx, problems, merged);
  verdictWriterProblems(prev.kind, merged, ctx, problems);
  const changes = { fields: {}, links: {} };
  for (const [k, v] of Object.entries(fields)) if (kd.fields[k]) changes.fields[k] = v;
  if (inRaw !== undefined) {
    const hit = typeof inRaw === 'string' ? ctx.resolve(inRaw) : null;
    if (hit?.problem) problems.push({ field: 'in', message: hit.problem });
    else if (!hit || hit.kind !== 'task') problems.push({ field: 'in', message: "'in' must name a task", works: ['a task (LIN-n or its task id)'] });
    else changes.in = hit.id;
  }
  if (toRaw !== undefined) {
    if (toRaw === null) changes.to = null;
    else { const t = resolveTo(toRaw, ctx); if (t.problem) problems.push(t.problem); else changes.to = t.value; }
  }
  const links = checkLinks(prev.kind, linkBody, ctx, problems);
  changes.links = links;
  return problems.length ? { problems } : { problems, changes };
}

/**
 * Check an end. `prev` is the current version and must not already be ended (the caller returns that case
 * unchanged, before this check). `into` names the record that takes over: required on handed-on and superseded,
 * allowed on any end (integration §2, api-review 6). A question's `dismissed` end is a person's (`ctx.by`, LIN-4550).
 */
export function checkEnd(prev, input, ctx) {
  const problems = [];
  const kd = KINDS.kinds[prev.kind];
  const { state, reason, into } = input;
  if (!kd.ends.includes(state)) problems.push({ field: 'state', message: `'${state}' is not an end of ${prev.kind}; its ends: ${kd.ends.join(', ')}`, works: kd.ends });
  else dismissedWriterProblems(prev, state, ctx, problems);
  if (!reason || typeof reason !== 'string' || !reason.trim()) problems.push({ field: 'reason', message: 'an end needs a reason' });
  if (KINDS.takeover.includes(state) && !into) problems.push({ field: 'into', message: `${state} names the record that takes over: "into": "<id>"` });
  if (into !== undefined && into !== null && (typeof into !== 'string' || ctx.currentVersion(into) === null || ctx.currentVersion(into) === undefined)) {
    problems.push({ field: 'into', message: `'into' '${into}' does not resolve` });
  }
  return { problems };
}

/**
 * Check a link call: `links` as in a write. Only adds (a revise that names links adds them).
 */
export function checkLink(prev, links, ctx) {
  const problems = [];
  verdictWriterProblems(prev.kind, prev.fields || {}, ctx, problems);
  const normalized = checkLinks(prev.kind, links || {}, ctx, problems);
  return problems.length ? { problems } : { problems, links: normalized };
}

/** The 422 body: every problem at once, each with what would work. */
export function refusalOf(problems) {
  return { error: problems.length === 1 ? problems[0].message : `${problems.length} problems: ${problems.map((p) => p.message).join('; ')}`, problems };
}
