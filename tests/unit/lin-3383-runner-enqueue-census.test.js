// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3383 — runner-enqueue census (S1.4 of LIN-2954; house pattern: the C1
 * scanner in lin-3136-enqueue-census.test.js).
 *
 * A Node file walk (not `rg`) over `routes/`, `lib/` and `server.js` that
 * re-bounds, at the current tree, every place that can write a runner-consumed
 * queue row, and fails on any member missing from the table below. Each row
 * carries a verdict (`gated | token-scoped`) and a reason; a gated row also names
 * the handler/function whose text must hold the gate before the sink.
 *
 * Sinks scanned: createDispatchItem( · dispatchSessionFollowUp( ·
 * expandCascadeAborts( · addFeedback( · _mintWake( · .addItem(.
 * LIN-3398/LIN-3409 widen the class from "enqueue" to "any runner-state
 * mutation" with the five store methods .removeItem( · .trimSessionBudget( ·
 * .setWorkspaceHalt( · .clearWorkspaceHalt( · .revokeToken(. Verdicts:
 * `gated | token-scoped | store-gated | test-only`. `store-gated` (a row only for
 * routes/proxy-tokens-admin.js `.revokeToken(`): the owner check lives inside
 * ProxyTokenStore.revokeToken, so the row asserts the call passes the requester
 * `{ workspaceId, accountId }`; the store-level tests back the check itself.
 * `test-only` (a row only for routes/test.js): the /test cleanup route. There is
 * no `pending` verdict.
 * Execute-mode callers scanned: runAgentTurn(. A caller's mode comes from its
 * TABLE ROW, never from a literal in the call: Task Chat's call contains
 * `followUpMode: 'propose'` inside a conditional spread, so a text rule would
 * classify the one ordinary-turn execute caller as propose-only.
 *
 * Mutation witnesses run the same scanners over planted copies of the tree.
 *
 * LIN-3601: the four dispatch-entrance files (routes/dispatch.js,
 * routes/proxy-dispatch.js, routes/proxy-kickoff.js, lib/dispatch-entrance.js) are
 * judged as ONE unit (E_MEMBERS): each sink kind must occur in E at least once and
 * an unlisted kind fails. Which route reaches a sink, and behind which gate, is
 * carried by the route sweeps (dispatch-entrance-session-owner-sweep and
 * dispatch-entrance-proxy-grant-sweep), which call the routes over HTTP.
 *
 * LIN-3861: the workspace-API unit (W: routes/workspace-api.js and routes/workspace-api-*.js,
 * tests/unit/lib/workspace-api-unit.js) is the second unit. The feedback row (3-4) is keyed to W,
 * not to a file name, so the LIN-2246 moves can place the feedback handler and its two helpers in any
 * W file: the handler is found in EXACTLY ONE W file (zero or two fails), `count` is exact over W, and
 * `onlyCalledIn` holds over W. Its witnesses plant in whichever W file holds the anchor and fail loudly
 * if none does (the plantInE shape of lin-3134-declared-mint-census.test.js).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { isWorkspaceApiUnitFile } from './lib/workspace-api-unit.js';

// LIN-3635: feedbackSubmitLimiter skips only under NODE_ENV=test; this file posts the
// route more than its 5-per-window budget.
process.env.NODE_ENV = 'test';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

function loadTree() {
  const files = [...walk(join(REPO, 'routes')), ...walk(join(REPO, 'lib')), join(REPO, 'server.js')];
  return files.map(p => ({ file: relative(REPO, p).split('\\').join('/'), src: readFileSync(p, 'utf8') }));
}

const GATE = 'resolveRunnerOwnerRefusal(';
const VERDICTS = ['gated', 'token-scoped', 'store-gated', 'test-only'];

// The seams themselves: the factory and the store implement the sinks and serve
// proxy/orchestrator callers with no session, which is exactly why the gate is
// not inside them (plan, "Do not place the gate inside createDispatchItem").
const IMPLEMENTATION_FILES = new Set([
  'lib/dispatch-factory.js', 'lib/dispatch-store.js',
  // LIN-3409: the halt store and the two token stores implement the new sinks.
  'lib/workspace-halt.js', 'lib/proxy-tokens.js', 'lib/dispatch-tokens.js',
  // LIN-3423: operator-run account erasure cancels a person's queued runs through
  // DispatchQueueStore#removeItem. No session reaches it: only scripts/erase-account.mjs
  // imports it, besides the hourly abandoned-account sweep (LIN-4686), which takes only the
  // sink-free `deleteInventoryRows`; tests/unit/account-erasure.test.js fails if a route,
  // server.js or another lib module ever imports it, or if that delete ever reaches a sink.
  'lib/account-erasure.js'
]);

const SINK_RE = /\b(createDispatchItem|dispatchSessionFollowUp|expandCascadeAborts|addFeedback|_mintWake)\(|\.(addItem|removeItem|trimSessionBudget|setWorkspaceHalt|clearWorkspaceHalt|revokeToken)\(/g;

/** Non-comment, non-import, non-definition sink hits: [{file, line, sink}]. */
function findSinks(tree) {
  const hits = [];
  for (const { file, src } of tree) {
    if (IMPLEMENTATION_FILES.has(file)) continue;
    src.split('\n').forEach((text, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(text) || /^\s*import\b/.test(text)) return;
      if (/\b(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(/.test(text)) return; // a definition, not a call
      for (const m of text.matchAll(SINK_RE)) {
        hits.push({ file, line: i + 1, sink: m[1] || m[2] });
      }
    });
  }
  return hits;
}

/**
 * The member table. `count` is how many hits of `sink` the file holds.
 * gated rows: `handler` locates the route registration (its text runs to the
 * next top-level `router.` registration), `before` lists the call tokens that
 * must each be preceded, inside that text, by GATE (or the row's own `gate`).
 */
const MEMBERS = [
  { id: '3-4', unit: 'W', sink: 'createDispatchItem', count: 2, verdict: 'gated',
    reason: 'feedback triage + autopilot lanes; the two helper callers below are the only entry and sit in the feedback handler',
    handler: "router.post('/workspace/:urlKey/api/feedback'", before: ['enqueueFeedbackTriage(', 'enqueueFeedbackAutopilot('],
    onlyCalledIn: ['enqueueFeedbackTriage(', 'enqueueFeedbackAutopilot('] },
  { id: 5, file: 'lib/follow-up-dispatch.js', sink: 'createDispatchItem', count: 1, verdict: 'gated',
    reason: 'enqueueFollowUp (dispatchSessionFollowUp and the CI wake sweep, LIN-3661): fail-closed owner seam after derivation, before the factory',
    fn: 'export async function enqueueFollowUp(', before: ['createDispatchItem('] },
  { id: '5a', file: 'routes/dashboard.js', sink: 'dispatchSessionFollowUp', count: 1, verdict: 'gated',
    reason: 'dashboard run-proposal Apply: route-level owner check BEFORE the CAS claim (LIN-3254 refused-before-claiming), seam inside as backstop',
    handler: "router.post('/workspace/:urlKey/api/run/:runId/proposals/:id/apply'", before: ['runProposalsStore.apply(', 'dispatchSessionFollowUp('],
    passes: ['ownerCheck:', 'workspaceId:'] },
  { id: '5b', file: 'routes/flight-companion.js', sink: 'dispatchSessionFollowUp', count: 1, verdict: 'gated',
    reason: 'Flight Companion approve-follow-up: the seam is the gate (fails closed on missing owner params)',
    handler: "router.post('/workspace/:urlKey/api/flight-companion/approve-follow-up'", before: [],
    passes: ['ownerCheck:', 'workspaceId:'] },
  { id: 6, file: 'lib/chat-tools.js', sink: 'createDispatchItem', count: 1, verdict: 'gated',
    reason: 'send_follow_up (execute mode): injected enqueueGuard, absent guard refuses',
    fn: 'send_follow_up: async (', before: ['enqueueGuard(', 'createDispatchItem('], gateToken: 'enqueueGuard(', failClosed: "typeof enqueueGuard !== 'function'" },
  { id: 7, file: 'routes/collective.js', sink: 'createDispatchItem', count: 1, verdict: 'gated',
    reason: 'Collective start: per participant workspace, a seat the session does not own is ok:false',
    handler: "router.post('/workspace/:urlKey/collective/start'", before: ['createDispatchItem('] },
  { id: 9, file: 'routes/proxy-runner.js', sink: 'addFeedback', count: 1, verdict: 'token-scoped',
    reason: 'runner token write; comes from the runner itself, not a session' },
  // LIN-3398 / LIN-3409: runner-state mutations other than enqueue.
  { id: 14, file: 'routes/proxy-halt.js', sink: 'setWorkspaceHalt', count: 1, verdict: 'gated',
    reason: 'proxy halt POST: owner-only on the token\'s own workspace id and creator, 409 for an unbound token (LIN-3409)',
    handler: 'router.post(HALT_ROUTE', before: ['setWorkspaceHalt('], gateToken: 'refuseUnlessOwner(',
    helper: { fn: 'async function refuseUnlessOwner(', contains: ['resolveRunnerOwnerRefusal(', 'req.proxyWorkspaceId', 'req.proxyCreatedBy', "code: 'PROXY_TOKEN_UNBOUND'", 'refusal.status === 503 ? 500'] } },
  { id: 14, file: 'routes/proxy-halt.js', sink: 'clearWorkspaceHalt', count: 1, verdict: 'gated',
    reason: 'proxy halt DELETE (resume): the same gate as POST (LIN-3409)',
    handler: 'router.delete(HALT_ROUTE', before: ['clearWorkspaceHalt('], gateToken: 'refuseUnlessOwner(' },
  { id: 15, file: 'routes/proxy-tokens-admin.js', sink: 'revokeToken', count: 1, verdict: 'store-gated',
    reason: 'ProxyTokenStore.revokeToken owner-checks a grant-bearing lineage itself (it owns the seam and the branch logic); the route must pass the requester',
    handler: "router.delete('/workspace/:urlKey/api/proxy/tokens/:tokenId'", passes: ['workspaceId:', 'accountId:'] },
  // LIN-3846: the Settings page's two halt writers (running/halt and the Undo of a halt entry)
  // share one function, so each sink has exactly one site, and that function gates itself first.
  { id: 17, file: 'routes/settings.js', sink: 'setWorkspaceHalt', count: 1, verdict: 'gated',
    reason: 'Settings pause/stop and Undo of a halt entry: owner-only; writeHalt gates before the write (the handlers also gate earlier, so a member is refused before a reason or a conflict is looked at)',
    fn: 'async function writeHalt(', before: ['setWorkspaceHalt('], gateToken: 'haltRefusal(',
    helper: { fn: 'const haltRefusal = (', contains: ['resolveRunnerOwnerRefusal(', 'workspaceOwnerCheck', 'req.workspace.id', 'req.session?.accountId'] } },
  { id: 17, file: 'routes/settings.js', sink: 'clearWorkspaceHalt', count: 1, verdict: 'gated',
    reason: 'Settings resume and Undo of a stop: the same function and the same gate',
    fn: 'async function writeHalt(', before: ['clearWorkspaceHalt('], gateToken: 'haltRefusal(' },
  { id: 16, file: 'routes/test.js', sink: 'clearWorkspaceHalt', count: 1, verdict: 'test-only',
    reason: '/test cleanup route, mounted only under the test harness; no session, no member identity' }
];

/**
 * LIN-3601: the dispatch entrances (E) are ONE unit. routes/dispatch.js,
 * routes/proxy-dispatch.js, routes/proxy-kickoff.js and lib/dispatch-entrance.js
 * used to be rows of MEMBERS, each keyed to a file, a registration and an exact
 * sink count, which is what stopped the three entrances sharing one authority
 * (LIN-3592, lib/dispatch-entrance.js:10-12). They are now judged as a unit:
 * each sink KIND in the table must still occur at least once somewhere in E, and
 * a sink kind that is not in the table fails the census. Which route may reach a
 * sink, and behind which gate, is no longer a statement about source position:
 *   - the session routes (gated verdicts): dispatch-entrance-session-owner-sweep.test.js
 *     calls every route of routes/dispatch.js as a non-owner on a runner target;
 *   - the proxy routes (token-scoped verdicts): dispatch-entrance-proxy-grant-sweep.test.js
 *     calls every write route of the composer with a token lacking `dispatch`.
 * Non-E rows keep their exact counts and positional gates (MEMBERS above).
 */
const E_FILES = new Set(['routes/dispatch.js', 'routes/proxy-dispatch.js', 'routes/proxy-kickoff.js', 'lib/dispatch-entrance.js']);
// LIN-3861: a sink in any workspace-API unit file is counted under the one key `W`.
const inW = (file) => isWorkspaceApiUnitFile(file);
const siteOf = (file) => (inW(file) ? 'W' : file);
const E_MEMBERS = [
  { sink: 'createDispatchItem', verdict: 'gated', reason: 'session POST /api/dispatch (LIN-3383 owner gate: every browser launcher lands here) and the four proxy POSTs behind requireGrant(\'dispatch\') (LIN-3136; the grant is minted owner-checked only)' },
  { sink: 'expandCascadeAborts', verdict: 'gated', reason: 'cascade abort expansion writes runner-consumed abort rows without the factory: the session POST behind the owner gate, the proxy POST behind the dispatch grant' },
  { sink: 'addFeedback', verdict: 'token-scoped', reason: 'runner/feedback-token write; comes from the runner itself, not a session' },
  { sink: 'setWorkspaceHalt', verdict: 'gated', reason: 'session halt POST: owner-only (LIN-3408), gate after mode validation and before the write' },
  { sink: 'clearWorkspaceHalt', verdict: 'gated', reason: 'session halt DELETE (resume): owner-only (LIN-3408)' },
  { sink: 'removeItem', verdict: 'gated', reason: 'session queue-item delete: owner-only for runner targets (LIN-3408); the gate reads the row for its target first, which writes nothing' },
  { sink: 'trimSessionBudget', verdict: 'gated', reason: 'session trim: owner-only for runner targets (LIN-3408)' },
  { sink: 'revokeToken', verdict: 'gated', reason: 'dispatch-token revoke (the dispatch-token store has no owner seam and one branch, so it is gated at its route; LIN-3408)' }
];

/** Execute-mode caller table. `mode` is authoritative (see header). */
const AGENT_TURN_CALLERS = [
  { file: 'routes/task-chat.js', index: 0, mode: 'execute-unless-run-scoped',
    reason: 'ordinary (not run-scoped) Task Chat turn runs send_follow_up in execute mode' },
  { file: 'routes/flight-companion.js', index: 0, mode: 'execute',
    reason: 'FC turn ("reply"): user-initiated turn executes send_follow_up' },
  { file: 'routes/flight-companion.js', index: 1, mode: 'propose',
    reason: "FC boot: followUpMode 'propose'" },
  { file: 'routes/proxy-flight-companion.js', index: 0, mode: 'propose',
    reason: "proxy FC: propose-only, pinned by lin-3136-enqueue-census C4" }
];

// ── scanning helpers ─────────────────────────────────────────────────────────

/** Text of the route registration beginning at `marker`, to the next `  router.`. */
function handlerText(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) return null;
  const rest = src.slice(start + marker.length);
  const next = rest.search(/\n  router\.(get|post|put|patch|delete|use)\(|\n  return router/);
  return src.slice(start, next === -1 ? src.length : start + marker.length + next);
}

function functionText(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) return null;
  // A function body ends at the next line that starts at the same-or-lower
  // indent with a closing brace, followed by a blank/definition; the table only
  // needs the span up to the sink, so the rest of the file is a safe upper bound
  // for "gate precedes sink" (it can only ever be satisfied by an earlier token).
  return src.slice(start);
}

/** The full text of a call beginning at `from` (balanced parens). */
function callBlock(src, from) {
  const open = src.indexOf('(', from);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (depth === 0) return src.slice(from, i + 1); }
  }
  return src.slice(from);
}

function gatedBefore(text, tokens, gate) {
  const violations = [];
  for (const token of tokens) {
    let from = 0; let seen = 0;
    for (;;) {
      const at = text.indexOf(token, from);
      if (at === -1) break;
      // skip a definition of the token (e.g. `async function enqueueFeedbackTriage(`)
      const lineStart = text.lastIndexOf('\n', at) + 1;
      const isDef = /function\s+\w*$/.test(text.slice(lineStart, at));
      if (!isDef) {
        seen++;
        const g = text.indexOf(gate);
        if (g === -1 || g > at) violations.push(`${token} is reached before ${gate}`);
      }
      from = at + token.length;
    }
    if (seen === 0) violations.push(`${token} was not found where the table says it is`);
  }
  return violations;
}

function scanSinks(tree) {
  const v = [];
  const allHits = findSinks(tree);
  // LIN-3601: E is one unit. A sink kind must still occur somewhere in E, and an
  // unlisted kind fails; position and count inside E are the sweeps' concern.
  const hits = allHits.filter(h => !E_FILES.has(h.file));
  const eHits = allHits.filter(h => E_FILES.has(h.file));
  const eKinds = new Set(E_MEMBERS.map(m => m.sink));
  for (const m of E_MEMBERS) {
    if (!m.reason) v.push(`E|${m.sink}: a row needs a recorded reason`);
    if (!VERDICTS.includes(m.verdict)) v.push(`E|${m.sink}: verdict must be one of ${VERDICTS.join(' | ')}`);
    if (!eHits.some(h => h.sink === m.sink)) v.push(`E|${m.sink}: no call left in the four entrance files — stale row, or the sink moved out of E`);
  }
  for (const sink of new Set(eHits.map(h => h.sink))) {
    if (!eKinds.has(sink)) {
      const where = eHits.filter(h => h.sink === sink).map(h => `${h.file}:${h.line}`).join(',');
      v.push(`E|${sink}: an unlisted sink kind in the entrances (${where}) — give it a gated | token-scoped verdict and a sweep`);
    }
  }
  const counts = {};
  for (const h of hits) { const k = `${siteOf(h.file)}|${h.sink}`; counts[k] = (counts[k] || 0) + 1; }
  const listed = new Set();
  for (const m of MEMBERS) {
    const k = `${m.unit === 'W' ? 'W' : m.file}|${m.sink}`;
    if (listed.has(k)) v.push(`table lists ${k} twice`);
    listed.add(k);
    if (!m.reason) v.push(`${k}: a row needs a recorded reason`);
    if (!VERDICTS.includes(m.verdict)) v.push(`${k}: verdict must be one of ${VERDICTS.join(' | ')}`);
    // Each new verdict is bounded to its one file (and, for store-gated, one sink).
    if (m.verdict === 'test-only' && m.file !== 'routes/test.js') v.push(`${k}: test-only is only for routes/test.js`);
    if (m.verdict === 'store-gated' && !(m.file === 'routes/proxy-tokens-admin.js' && m.sink === 'revokeToken')) v.push(`${k}: store-gated is only for routes/proxy-tokens-admin.js .revokeToken(`);
    if ((counts[k] || 0) !== m.count) v.push(`${k}: expected ${m.count} sink(s), found ${counts[k] || 0}`);
  }
  for (const k of Object.keys(counts)) {
    if (!listed.has(k)) {
      const lines = hits.filter(h => `${siteOf(h.file)}|${h.sink}` === k).map(h => `${h.file}:${h.line}`).join(',');
      v.push(`${k}: an unlisted session-reachable sink (line ${lines}) — give it a gated | token-scoped verdict`);
    }
  }

  for (const m of MEMBERS.filter(x => x.verdict === 'gated' || x.verdict === 'store-gated')) {
    const where = m.handler || m.fn;
    let f;
    if (m.unit === 'W') {
      // LIN-3861: the handler is found in EXACTLY ONE W file; zero or two fails.
      const holders = tree.filter(t => inW(t.file) && (m.handler ? handlerText(t.src, m.handler) : functionText(t.src, m.fn)) !== null);
      if (holders.length !== 1) { v.push(`W (${where}): found in ${holders.length} workspace-API unit file(s) (${holders.map(h => h.file).join(', ') || 'none'}), expected exactly one`); continue; }
      f = holders[0];
    } else {
      f = tree.find(t => t.file === m.file);
      if (!f) { v.push(`${m.file}: missing`); continue; }
    }
    const file = f.file;
    const text = m.handler ? handlerText(f.src, m.handler) : functionText(f.src, m.fn);
    if (text === null) { v.push(`${file}: ${where} not found`); continue; }
    const gate = m.gateToken || GATE;
    for (const msg of gatedBefore(text, m.before || [], gate)) v.push(`${file} (${where}): ${msg}`);
    if (m.helper) {
      const helperText = functionText(f.src, m.helper.fn);
      if (helperText === null) v.push(`${file}: gate helper ${m.helper.fn} not found`);
      else for (const token of m.helper.contains) {
        if (!helperText.slice(0, helperText.indexOf('\n  }\n') + 1 || undefined).includes(token)) v.push(`${file}: gate helper ${m.helper.fn} lost ${token}`);
      }
    }
    if (m.failClosed && !text.includes(m.failClosed)) v.push(`${file} (${where}): missing the fail-closed branch ${m.failClosed}`);
    for (const token of m.passes || []) {
      const block = callBlock(text, text.indexOf(`${m.sink}(`));
      if (!block.includes(token)) v.push(`${file} (${where}): the ${m.sink}( call does not pass ${token}`);
    }
    // `onlyCalledIn` is over the whole unit for a W row: the handler's own text is the one inside, every other
    // call (in its file, or in any other W file) is outside.
    const scope = m.unit === 'W' ? tree.filter(t => inW(t.file)) : [f];
    for (const helper of m.onlyCalledIn || []) {
      const handlerStart = f.src.indexOf(m.handler);
      const handlerEnd = handlerStart + text.length;
      for (const t of scope) {
        let from = 0;
        for (;;) {
          const at = t.src.indexOf(helper, from);
          if (at === -1) break;
          const lineStart = t.src.lastIndexOf('\n', at) + 1;
          const isDef = /function\s+\w*$/.test(t.src.slice(lineStart, at));
          const inside = t === f && at >= handlerStart && at <= handlerEnd;
          if (!isDef && !inside) v.push(`${t.file}: ${helper} is also called outside ${m.handler} (ungated entry)`);
          from = at + helper.length;
        }
      }
    }
  }
  return v;
}

function scanAgentTurnCallers(tree) {
  const v = [];
  const byFile = {};
  for (const { file, src } of tree) {
    if (file === 'lib/agent-turn.js') continue; // the core's own definition
    const hits = [];
    src.split('\n').forEach((text, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(text) || /^\s*import\b/.test(text)) return;
      if (/\brunAgentTurn\(/.test(text)) hits.push(i);
    });
    if (hits.length) byFile[file] = src;
  }
  const seen = {};
  for (const [file, src] of Object.entries(byFile)) {
    let from = 0; let index = 0;
    for (;;) {
      const at = src.indexOf('runAgentTurn(', from);
      if (at === -1) break;
      const lineStart = src.lastIndexOf('\n', at) + 1;
      const prefix = src.slice(lineStart, at);
      if (!/^\s*(\/\/|\*)/.test(prefix) && !/import\b/.test(prefix) && !/function\s+$/.test(prefix)) {
        const row = AGENT_TURN_CALLERS.find(r => r.file === file && r.index === index);
        const label = `${file} runAgentTurn( #${index}`;
        if (!row) v.push(`${label}: an unlisted runAgentTurn( caller — record its mode (execute | propose) and gate it`);
        else {
          seen[`${file}#${index}`] = true;
          const block = callBlock(src, at);
          if (row.mode.startsWith('execute') && !block.includes('enqueueGuard:')) v.push(`${label}: an execute-mode caller must pass an enqueueGuard`);
          if (row.mode === 'propose' && !/followUpMode:\s*'propose'/.test(block)) v.push(`${label}: a propose-mode caller must set followUpMode: 'propose'`);
          if (row.mode.startsWith('execute') && !block.includes(GATE)) {
            // the guard closes over the resolver; it must be built from it in this file
            if (!src.includes(GATE)) v.push(`${label}: ${file} never builds its guard from ${GATE}`);
          }
        }
        index++;
      }
      from = at + 'runAgentTurn('.length;
    }
  }
  for (const row of AGENT_TURN_CALLERS) {
    if (!seen[`${row.file}#${row.index}`]) v.push(`${row.file} runAgentTurn( #${row.index}: listed but not found`);
    if (!row.reason) v.push(`${row.file}#${row.index}: a row needs a recorded reason`);
  }
  return v;
}

// ── the live tree ────────────────────────────────────────────────────────────

const TREE = loadTree();

describe('LIN-3383 census — every session-reachable runner enqueue sink is gated or token-scoped', () => {
  test('the live tree: every sink is in the table, every gated sink is behind its gate', () => {
    assert.deepEqual(scanSinks(TREE), []);
  });

  test('the live tree: every runAgentTurn( caller is in the table; execute callers carry the guard', () => {
    assert.deepEqual(scanAgentTurnCallers(TREE), []);
  });

  test('the table records a reason for every row and only the closed verdict set', () => {
    for (const m of MEMBERS) {
      assert.ok(m.reason && m.reason.length > 10, `${m.file}|${m.sink}`);
      assert.ok(VERDICTS.includes(m.verdict));
      assert.notEqual(m.verdict, 'pending', 'no interim pending verdict (LIN-3398 revision 4)');
    }
  });
});

// ── mutation witnesses ───────────────────────────────────────────────────────

const mutate = (file, fn) => TREE.map(t => (t.file === file ? { ...t, src: fn(t.src) } : t));
// LIN-3861: plant in whichever W file holds `anchor`; fails loudly if none does, so a witness can never
// pass by planting nothing (the plantInE shape of lin-3134-declared-mint-census.test.js).
function mutateWHolding(anchor, fn) {
  let planted = false;
  const out = TREE.map(t => {
    if (planted || !inW(t.file) || !t.src.includes(anchor)) return t;
    planted = true;
    return { ...t, src: fn(t.src) };
  });
  assert.ok(planted, `mutation anchor not found in the workspace-API unit: ${anchor}`);
  return out;
}
const W_FILE_START = /^routes\/workspace-api(?:-[^/]+)?\.js/;

describe('LIN-3383 census — mutation witnesses', () => {
  // LIN-3601: 'removing the Dispatch route gate' and 'moving the cascade expansion
  // above the gate' (formerly here) planted into routes/dispatch.js text. The
  // property is now carried by dispatch-entrance-session-owner-sweep.test.js,
  // 'POST /workspace/:urlKey/api/dispatch — owner-gated' (non-owner on cli, web and
  // absent targets, plus the abort, cascade and followUpTo bodies). Both old
  // mutations were shown failing that test in a scratch copy (PR evidence).

  test('removing the feedback lane gate fails the census', () => {
    const v = scanSinks(mutateWHolding("router.post('/workspace/:urlKey/api/feedback'", s => s.replaceAll('resolveRunnerOwnerRefusal(', 'noGate(')));
    assert.ok(v.some(m => W_FILE_START.test(m) && m.includes('enqueueFeedbackTriage(')), v.join('\n'));
  });

  test('a second, ungated caller of a feedback helper fails the census', () => {
    const v = scanSinks(mutateWHolding("router.post('/workspace/:urlKey/api/feedback'", s => s.replace("  router.post('/workspace/:urlKey/api/feedback'", "  router.post('/workspace/:urlKey/api/x', async () => { await enqueueFeedbackTriage(); });\n  router.post('/workspace/:urlKey/api/feedback'")));
    assert.ok(v.some(m => m.includes('also called outside')), v.join('\n'));
  });

  test('removing the Apply pre-claim gate fails the census', () => {
    const v = scanSinks(mutate('routes/dashboard.js', s => s.replace('const refusal = await resolveRunnerOwnerRefusal(', 'const refusal = await (async () => null)(')));
    assert.ok(v.some(m => m.startsWith('routes/dashboard.js') && m.includes('runProposalsStore.apply(')), v.join('\n'));
  });

  test('Apply or FC approve that stops passing the owner params to the seam fails the census', () => {
    assert.ok(scanSinks(mutate('routes/dashboard.js', s => s.replace('          ownerCheck: workspaceOwnerCheck,\n          workspaceId: workspace.id,\n        });\n        if (outcome', '        });\n        if (outcome'))).some(m => m.includes('does not pass ownerCheck:')));
    assert.ok(scanSinks(mutate('routes/flight-companion.js', s => s.replace('        ownerCheck: workspaceOwnerCheck,\n        workspaceId: workspace.id,\n      });\n      res.status', '      });\n      res.status'))).some(m => m.includes('does not pass ownerCheck:')));
  });

  test('removing the seam gate inside enqueueFollowUp fails the census', () => {
    const v = scanSinks(mutate('lib/follow-up-dispatch.js', s => s.replace('const refusal = await resolveRunnerOwnerRefusal(', 'const refusal = await (async () => null)(')));
    assert.ok(v.some(m => m.startsWith('lib/follow-up-dispatch.js')), v.join('\n'));
  });

  test('removing the send_follow_up guard, or its fail-closed branch, fails the census', () => {
    assert.ok(scanSinks(mutate('lib/chat-tools.js', s => s.replace('const enqueueRefusal = await enqueueGuard({ target });', 'const enqueueRefusal = null;'))).some(m => m.startsWith('lib/chat-tools.js')));
    assert.ok(scanSinks(mutate('lib/chat-tools.js', s => s.replace("typeof enqueueGuard !== 'function'", 'false'))).some(m => m.includes('fail-closed branch')));
  });

  test('removing the Collective per-seat gate fails the census', () => {
    const v = scanSinks(mutate('routes/collective.js', s => s.replace('const seatRefusal = await resolveRunnerOwnerRefusal(', 'const seatRefusal = await (async () => null)(')));
    assert.ok(v.some(m => m.startsWith('routes/collective.js')), v.join('\n'));
  });

  test('an unlisted session-reachable sink fails the census', () => {
    const planted = [...TREE, { file: 'routes/new-feature.js', src: "export function r() {\n  router.post('/x', async () => {\n    await createDispatchItem({});\n  });\n}\n" }];
    assert.ok(scanSinks(planted).some(m => m.startsWith('routes/new-feature.js|createDispatchItem') && m.includes('unlisted')));
    const viaStore = [...TREE, { file: 'lib/new-helper.js', src: 'export async function go(store) {\n  return store.addItem(1, {});\n}\n' }];
    assert.ok(scanSinks(viaStore).some(m => m.startsWith('lib/new-helper.js|addItem')));
  });

  test('a new sink added to a listed file (count drift) fails the census', () => {
    const v = scanSinks(mutate('routes/collective.js', s => s + "\nawait createDispatchItem({});\n"));
    assert.ok(v.some(m => m.startsWith('routes/collective.js|createDispatchItem: expected 1')));
  });

  test("deleting Task Chat's guard fails the census (the member the research added)", () => {
    const v = scanAgentTurnCallers(mutate('routes/task-chat.js', s => s.replace('enqueueGuard: ({ target }) =>', 'unrelated: ({ target }) =>')));
    assert.ok(v.some(m => m.startsWith('routes/task-chat.js') && m.includes('must pass an enqueueGuard')), v.join('\n'));
  });

  test("deleting the FC reply's guard fails the census; the FC boot (propose) does not need one", () => {
    const v = scanAgentTurnCallers(mutate('routes/flight-companion.js', s => s.replace('enqueueGuard: ({ target }) =>', 'unrelated: ({ target }) =>')));
    assert.ok(v.some(m => m.startsWith('routes/flight-companion.js runAgentTurn( #0') && m.includes('enqueueGuard')), v.join('\n'));
    assert.ok(!v.some(m => m.includes('#1')));
  });

  test('a fifth runAgentTurn( caller fails the census', () => {
    const planted = mutate('routes/collective.js', s => s + "\nawait runAgentTurn({ turnKind: 'user-initiated' });\n");
    assert.ok(scanAgentTurnCallers(planted).some(m => m.startsWith('routes/collective.js runAgentTurn( #0') && m.includes('unlisted')));
    const second = mutate('routes/task-chat.js', s => s + "\nawait runAgentTurn({});\n");
    assert.ok(scanAgentTurnCallers(second).some(m => m.startsWith('routes/task-chat.js runAgentTurn( #1')));
  });

  test("a propose caller that drops followUpMode: 'propose' fails the census", () => {
    const v = scanAgentTurnCallers(mutate('routes/proxy-flight-companion.js', s => s.replace("followUpMode: 'propose'", "followUpMode: 'execute'")));
    assert.ok(v.some(m => m.startsWith('routes/proxy-flight-companion.js') && m.includes("followUpMode: 'propose'")), v.join('\n'));
  });
});

describe('LIN-3601 census — the entrances are one unit', () => {
  const E_FILE_LIST = [...E_FILES];

  test('every E file is part of the scanned tree (lib/dispatch-entrance.js included)', () => {
    for (const file of E_FILE_LIST) assert.ok(TREE.some(t => t.file === file), file);
  });

  test('moving a sink call between the entrance files does not change the verdict (the point of the ticket)', () => {
    // routes/dispatch.js's `.removeItem(` call, relocated into lib/dispatch-entrance.js:
    const moved = TREE.map(t => {
      if (t.file === 'routes/dispatch.js') return { ...t, src: t.src.replace('await dispatchQueueStore.removeItem(workspace.urlKey, itemId);', 'void 0;') };
      if (t.file === 'lib/dispatch-entrance.js') return { ...t, src: `${t.src}\nexport const moved = (store, k, id) => store.removeItem(k, id);\n` };
      return t;
    });
    assert.notDeepEqual(moved, TREE);
    assert.deepEqual(scanSinks(moved), []);
  });

  test('a sink KIND missing from the unit fails (stale row)', () => {
    const gone = TREE.map(t => (E_FILES.has(t.file) ? { ...t, src: t.src.replaceAll('.trimSessionBudget(', '.noLongerTrims(') } : t));
    assert.ok(scanSinks(gone).some(m => m.startsWith('E|trimSessionBudget') && m.includes('no call left')), scanSinks(gone).join('\n'));
  });

  // Re-targeted count-drift witness (LIN-3601): a new sink KIND in any one of the
  // four entrance files, lib/dispatch-entrance.js included, fails the census. A
  // new ROUTE in E is the session-owner / proxy-grant sweeps' to fail (their
  // enumerated-route count and missing-row checks).
  for (const file of E_FILE_LIST) {
    test(`a new sink kind planted in ${file} fails the census`, () => {
      const planted = mutate(file, s => `${s}\nexport const planted = (store) => store._mintWake(1);\n`);
      assert.ok(scanSinks(planted).some(m => m.startsWith('E|_mintWake') && m.includes('unlisted sink kind')), scanSinks(planted).join('\n'));
    });
  }
});

describe('LIN-3409 census — mutation witnesses for the runner-state sinks', () => {
  // LIN-3601: 'removing a session-route gate fails the census (halt POST/DELETE,
  // delete, trim, dispatch-token revoke)' and 'moving a session store write above
  // its gate' (formerly here) planted into routes/dispatch.js text. Covered by
  // dispatch-entrance-session-owner-sweep.test.js, one test per route
  // (POST/DELETE .../halt, DELETE .../:itemId, PATCH .../:sessionId/trim, DELETE
  // .../tokens/:tokenId — each 'owner-gated'). Each old mutation was shown failing
  // that test in a scratch copy (PR evidence).

  test('removing the proxy-halt gate call fails the census (POST and DELETE)', () => {
    for (const [handler, sink] of [['router.post(HALT_ROUTE', 'setWorkspaceHalt('], ['router.delete(HALT_ROUTE', 'clearWorkspaceHalt(']]) {
      const v = scanSinks(mutate('routes/proxy-halt.js', s => {
        const at = s.indexOf(handler);
        const end = at + (handlerText(s, handler) || '').length;
        return s.slice(0, at) + s.slice(at, end).replace('await refuseUnlessOwner(', 'await (async () => false)(') + s.slice(end);
      }));
      assert.ok(v.some(m => m.startsWith('routes/proxy-halt.js') && m.includes(sink) && m.includes('is reached before')), `${sink}: ${v.join('\n')}`);
    }
  });

  test('a proxy-halt gate helper that loses the resolver, the unbound 409 or the 503-to-500 map fails the census', () => {
    for (const [from, to] of [
      ['await resolveRunnerOwnerRefusal(', 'await (async () => null)('],
      ["code: 'PROXY_TOKEN_UNBOUND'", "code: 'X'"],
      ['refusal.status === 503 ? 500', 'refusal.status === 503 ? 503']
    ]) {
      const v = scanSinks(mutate('routes/proxy-halt.js', s => s.replace(from, to)));
      assert.ok(v.some(m => m.includes('gate helper') && m.includes('lost')), `${from}: ${v.join('\n')}`);
    }
  });

  test('the proxy-token revoke route that stops passing the requester fails the census (store-gated)', () => {
    const v = scanSinks(mutate('routes/proxy-tokens-admin.js', s => s.replace('        workspaceId: workspace.id,\n        accountId: req.session?.accountId\n', '')));
    assert.ok(v.some(m => m.startsWith('routes/proxy-tokens-admin.js') && m.includes('does not pass')), v.join('\n'));
  });

  test('a new, unlisted runner-state sink fails the census', () => {
    for (const call of ['store.removeItem(1, 2)', 'store.trimSessionBudget(1)', 'store.setWorkspaceHalt(1, {})', 'store.clearWorkspaceHalt(1)', 'tokens.revokeToken(1, 2)']) {
      const planted = [...TREE, { file: 'routes/new-feature.js', src: `export function r(store, tokens) {\n  return ${call};\n}\n` }];
      assert.ok(scanSinks(planted).some(m => m.startsWith('routes/new-feature.js|') && m.includes('unlisted')), call);
    }
  });

  test('a new sink added to a listed file (count drift) fails the census', () => {
    const v = scanSinks(mutate('routes/proxy-halt.js', s => s + '\nawait workspaceHaltStore.setWorkspaceHalt(1, {});\n'));
    assert.ok(v.some(m => m.startsWith('routes/proxy-halt.js|setWorkspaceHalt: expected 1')), v.join('\n'));
  });

  test('the new verdicts stay bounded to their one file', () => {
    const saved = MEMBERS.slice();
    try {
      MEMBERS.push({ id: 'x', file: 'routes/dispatch.js', sink: 'addFeedback2', count: 0, verdict: 'test-only', reason: 'moved out of routes/test.js' });
      MEMBERS.push({ id: 'y', file: 'routes/dispatch.js', sink: 'revokeToken2', count: 0, verdict: 'store-gated', reason: 'moved out of the proxy revoke route' });
      const v = scanSinks(TREE);
      assert.ok(v.some(m => m.includes('test-only is only for routes/test.js')), v.join('\n'));
      assert.ok(v.some(m => m.includes('store-gated is only for routes/proxy-tokens-admin.js')), v.join('\n'));
    } finally {
      MEMBERS.length = 0; MEMBERS.push(...saved);
    }
    assert.deepEqual(scanSinks(TREE), [], 'the live table is restored');
  });

  test('there is no pending verdict, and the closed set is exactly the four named', () => {
    assert.deepEqual(VERDICTS, ['gated', 'token-scoped', 'store-gated', 'test-only']);
  });
});

// ── LIN-3861: the feedback row is a W row ────────────────────────────────────
// Witnesses are built from a SYNTHETIC unit (the tree with every W file taken out, plus synthetic W
// files), never from the live text of routes/workspace-api.js, which is free to move.
describe('LIN-3861 census — the feedback row (3-4) is judged over the workspace-API unit', () => {
  const HANDLER = "  router.post('/workspace/:urlKey/api/feedback', async (req, res) => {\n    const refusal = await resolveRunnerOwnerRefusal(req);\n    await enqueueFeedbackTriage();\n    await enqueueFeedbackAutopilot();\n  });\n";
  const HELPERS = "  async function enqueueFeedbackTriage() {\n    return createDispatchItem({ lane: 1 });\n  }\n  async function enqueueFeedbackAutopilot() {\n    return createDispatchItem({ lane: 2 });\n  }\n";
  const wrap = (body) => `export function createRoutes(router) {\n${body}  return router;\n}\n`;
  const unitOf = (map) => [...TREE.filter(t => !inW(t.file)), ...Object.entries(map).map(([file, src]) => ({ file, src }))];
  const w = (map) => scanSinks(unitOf(map));

  test('handler and helpers in one synthetic W file, in routes/workspace-api-x.js, or helpers in a sibling, all pass', () => {
    assert.deepEqual(w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER) }), []);
    assert.deepEqual(w({ 'routes/workspace-api-x.js': wrap(HELPERS + HANDLER) }), []);
    // the helpers may be defined anywhere in the unit; only their CALLS are bound to the handler
    assert.deepEqual(w({ 'routes/workspace-api.js': wrap(HANDLER), 'routes/workspace-api-feedback.js': wrap(HELPERS) }), []);
  });

  test('a third createDispatchItem( in any W file fails the exact count (2)', () => {
    const v = w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER), 'routes/workspace-api-x.js': wrap("  async function other() {\n    return createDispatchItem({ lane: 3 });\n  }\n") });
    assert.ok(v.some(m => m.startsWith('W|createDispatchItem: expected 2 sink(s), found 3')), v.join('\n'));
  });

  test('one lane removed fails the exact count (found 1)', () => {
    const one = "  async function enqueueFeedbackTriage() {\n    return createDispatchItem({ lane: 1 });\n  }\n";
    const v = w({ 'routes/workspace-api.js': wrap(one + HANDLER.replace('    await enqueueFeedbackAutopilot();\n', '')) });
    assert.ok(v.some(m => m.startsWith('W|createDispatchItem: expected 2 sink(s), found 1')), v.join('\n'));
  });

  test('the handler found in zero W files fails, and in two W files fails (exactly one)', () => {
    const zero = w({ 'routes/workspace-api.js': wrap(HELPERS) });
    assert.ok(zero.some(m => m.includes('found in 0 workspace-API unit file(s)') && m.includes('expected exactly one')), zero.join('\n'));
    const two = w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER), 'routes/workspace-api-x.js': wrap(HANDLER) });
    assert.ok(two.some(m => m.includes('found in 2 workspace-API unit file(s)') && m.includes('expected exactly one')), two.join('\n'));
  });

  test('a helper called outside the handler, in the same W file or in another W file, fails (ungated entry)', () => {
    const same = w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER + "  router.post('/workspace/:urlKey/api/x', async () => {\n    await enqueueFeedbackTriage();\n  });\n") });
    assert.ok(same.some(m => m.includes('enqueueFeedbackTriage( is also called outside')), same.join('\n'));
    const other = w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER), 'routes/workspace-api-x.js': wrap("  router.get('/x', async () => {\n    await enqueueFeedbackAutopilot();\n  });\n") });
    assert.ok(other.some(m => m.startsWith('routes/workspace-api-x.js: enqueueFeedbackAutopilot( is also called outside')), other.join('\n'));
  });

  test('the owner gate removed from the handler (wherever it sits) fails', () => {
    const v = w({ 'routes/workspace-api-x.js': wrap(HELPERS + HANDLER.replace('resolveRunnerOwnerRefusal(req)', 'noGate(req)')) });
    assert.ok(v.some(m => m.startsWith('routes/workspace-api-x.js') && m.includes('is reached before resolveRunnerOwnerRefusal(')), v.join('\n'));
  });

  test('a createDispatchItem( in a non-W file is not the feedback row: it fails as an unlisted sink', () => {
    const v = w({ 'routes/workspace-api.js': wrap(HELPERS + HANDLER), 'routes/zz-lane.js': wrap("  async function lane() {\n    return createDispatchItem({ lane: 4 });\n  }\n") });
    assert.ok(v.some(m => m.startsWith('routes/zz-lane.js|createDispatchItem') && m.includes('unlisted')), v.join('\n'));
  });

  test('mutateWHolding fails loudly when no W file holds the anchor (a witness cannot pass by planting nothing)', () => {
    assert.throws(() => mutateWHolding('this anchor is in no workspace-API file', s => s), /mutation anchor not found in the workspace-API unit/);
  });
});
