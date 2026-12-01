#!/usr/bin/env node
/**
 * LIN-3098 S2 — the runner helper.
 *
 * A person's Claude Code session becomes the runner for their Harbour
 * workspace (LIN-3098). The session is the brain: it reads what this helper
 * prints and runs one subagent per item. This helper holds the rules and the
 * credentials, so the session never has to improvise either:
 *
 *   - It keeps the runner's own credential at rest behind the kit's single
 *     storage function (`credentialStore`, imported from broker.mjs) and
 *     never prints it or any item bootstrap.
 *   - It decides, per polled item, whether to take it (`pollDecision`), and a
 *     refused item is LEFT QUEUED, never taken and then failed (B1).
 *   - It starts one broker per taken item (broker.mjs), so a subagent reaches
 *     Harbour through a same-user Unix socket and never holds a token.
 *   - It keeps an ids-only ledger (`ledger.json`): which subagent ran which
 *     item, the lineage's first item (`stepId`), its state, and the
 *     fingerprint of the runner token that took it.
 *   - Every feedback post carries the lineage's `stepId` (NB1), so a
 *     subagent's usage records count once however many wakes it ran.
 *
 * The file is self-contained (Node built-ins plus ./broker.mjs, Node 18+)
 * because the served runner prompt (S3) hands it to the person's machine.
 *
 * Commands (all print one JSON object on stdout):
 *   recover [--session <id>]    before login: fail this token's lost rows, list orphans
 *   login                       stdin: the /runner credential block (or a bare bootstrap)
 *   poll                        decide every queued item; apply a stop halt's sweep
 *   wait                        long-poll in the background, refreshing the heartbeat
 *   take <id>                   take an approved item, start its broker, print its prompt
 *   handoff <id> <agentId>      record the subagent and post the [handoff] marker
 *   feedback <id> <kind> <msg>  post a marker with the lineage's stepId
 *   usage <agentId>             post the subagent's per-request usage records from its transcript
 *   stop-broker <id>            stop an item's broker
 *   ledger | status             print the ledger / heartbeat and credential state
 *   open                        list the items left open (still running) and the owner's options
 * Every command takes `--url-key <k>` (needed only when more than one
 * workspace is set up) and `--home <dir>` (default ~/.harbour-runner).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  credentialStore,
  ensurePrivateDir,
  isHeartbeatStale,
  stopBroker,
  describeConnectFailure,
  BROKER_HOST,
  BROKER_STALE_MS,
  BROKER_SLEEP_GAP_MS
} from './broker.mjs';

/**
 * LIN-4624: a ledger row names its step `stepId`. A row an earlier kit wrote names it by the old name, and a kit
 * upgraded while its sessions run reads those rows: without the old name every fallback is the row's own itemId, which
 * after a follow-up is the wrong step. The one accessor every ledger read goes through, until R4 retires the old name;
 * this kit writes only `stepId`.
 */
const stepIdOfRow = (row) => row?.stepId || row?.rootItemId || null;

export { isHeartbeatStale };

export const RUNNER_HARNESS = 'claude-code';
// NB2: another consumer (a Simple Dispatcher) polled this workspace within
// this window, so two runners would race for the same items. The runner stops.
// No wider than Harbour's own NOBODY_LISTENING_MS (20 min) limit
// (lib/consumer-poll-warning.js), so anything called recent here Harbour also
// calls active.
export const OTHER_CONSUMER_RECENT_MS = 10 * 60 * 1000;
// NB3: with less than this left on the 24h runner token, fresh items are left
// queued. Follow-ups, wakes and aborts still flow, so running work can finish
// under the token that took it.
export const FRESH_TAKE_MIN_TOKEN_LIFE_MS = 2 * 60 * 60 * 1000;
export const WATCHDOG_STALL_MIN = 20;
export const WATCHDOG_FAIL_MIN = 60;
export const WAIT_CAP_MS = 25 * 60 * 1000;
export const WAIT_POLL_MS = 30 * 1000;
// LIN-3676: a stalled row's Harbour read and transcript tail are reused this long between passes.
export const WAIT_EVIDENCE_TTL_MS = 60 * 1000;
// LIN-3676: the closing-contract line is the last entry, so only the file's tail is read.
export const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
// A queued id `wait` already reported as work is not reported again inside
// this window (the re-armed wait would otherwise see it before it is taken).
export const WAIT_DEBOUNCE_MS = 2 * 60 * 1000;
export const WAIT_HEARTBEAT_MS = 30 * 1000;

const MAX_FEEDBACK_MESSAGE_LENGTH = 2000;
// LIN-3451: the targets Simple Dispatcher takes (targets.js) and Harbour's
// SESSION_TARGETS (lib/dispatch-targets.js). Copied in because the kit is
// self-contained; tests/unit/runner-kit-contract.test.js pins the copy.
export const SESSION_TARGETS = Object.freeze(['cli', 'web']);
const TERMINAL_RE = /^\s*\[(done|complete|failed|aborted|skipped)\]/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ORPHAN_COPY = 'These rows were taken by a runner that is gone. They stay `taken` — Harbour keeps the history for the project\'s lifetime, so nothing expires them and nothing can close them from here. A parent Autopilot waiting on one hangs: re-dispatch the task from Harbour.';
// What the owner can do about a row the runner leaves open (`runner open`).
// Every open row gets this one text: a `[blocked]` item is still `running`
// and `taken`, so it needs no separate wording.
export const OPEN_OPTIONS_COPY = [
  'Options for each open item:',
  '- Resume: enqueue a follow-up to the item id. While this runner session is alive and the item has a subagent, `take` continues that same subagent. If the item is `[blocked]` waiting on you, your answer is that follow-up.',
  '- Abort: enqueue an abort for the item id. A live runner stops the subagent and posts `[aborted]`, which closes the item in Harbour.',
  `- If this runner is gone: ${ORPHAN_COPY}`
].join('\n');

// ─── Pure decisions ──────────────────────────────────────────────────────────

/** Short, stable, one-way fingerprint of a token: identifies it without holding it. */
export function tokenFingerprint(token) {
  return `sha256:${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}`;
}

export function promptDigest(prompt) {
  return crypto.createHash('sha256').update(prompt == null ? '' : String(prompt)).digest('hex');
}

/**
 * Q4: is this item the owner's? Decided on the POLL result, before any take.
 * An owner dispatch passes; a server-minted wake (no attribution of its own)
 * passes only when the dispatch it wakes reads as the owner's. Everything else
 * is left queued. Fails closed with no owner id.
 */
export function attributeItem(item, { ownerAccountId, wakeRoot = null }) {
  if (!ownerAccountId) return { pass: false, reason: 'no-owner' };
  if (item.dispatchedBy === ownerAccountId) return { pass: true, reason: 'owner' };
  if (item.kind === 'wake' && item.dispatchedBy == null && item.followUpTo) {
    if (wakeRoot && wakeRoot.id === item.followUpTo && wakeRoot.dispatchedBy === ownerAccountId) {
      return { pass: true, reason: 'owner-wake' };
    }
    return { pass: false, reason: 'wake-root-not-owner' };
  }
  return { pass: false, reason: 'not-owner' };
}

/**
 * The wake rule's root, from a `GET /api/proxy/dispatch/:followUpTo` read.
 * The id is only ever what the watch body says (null when absent), never the
 * id the read was keyed by, so attributeItem's id check stays a real check.
 */
export function wakeRootFrom(res) {
  if (!res || res.status !== 200) return null;
  return { id: res.json?.id ?? null, dispatchedBy: res.json?.dispatchedBy ?? null };
}

/** N2: this runner is Claude Code only. `null` passes (wakes inherit). */
export function harnessDecision(item) {
  if (item.harness == null || item.harness === RUNNER_HARNESS) return null;
  return `harness:${item.harness}`;
}

// LIN-3211: the prose bootstrap exchange line every Harbour emitter writes
// (lib/proxy-preamble.js, public/common.js, public/proxy.js, the Collective
// builder). A bootstrap is 43 base64url chars (32 random bytes), prefixed `hbp_`
// when minted since LIN-3795; legacy bootstraps are unprefixed. The kit is
// standalone and cannot import lib/harbour-token-format.js; a test pins this.
const PROSE_EXCHANGE_RE = /curl -X POST -H "Authorization: Bearer (?:hbp_)?[A-Za-z0-9_-]{43}" \S+\/api\/proxy\/token/;

/**
 * LIN-3211: a runner subagent never holds a token, so an item whose prompt
 * carries one in prose is never taken, whether or not it also has a structured
 * `bootstrapToken`. The prompt is passed verbatim, so leave rather than strip.
 */
export function credentialInProseRefusal(item) {
  if (item.abort) return false;
  return typeof item.prompt === 'string' && PROSE_EXCHANGE_RE.test(item.prompt);
}

/** Confirm a polled item against its own `GET /api/proxy/dispatch/:id/prompt` read. */
export function confirmItem(pollItem, promptRead) {
  if (pollItem.abort) return { ok: true, reason: 'abort-row' };
  if (!promptRead || promptRead.id !== pollItem.id) return { ok: false, reason: 'prompt-unreadable' };
  if (promptRead.prompt !== pollItem.prompt) return { ok: false, reason: 'prompt-mismatch' };
  if ((promptRead.followUpTo || null) !== (pollItem.followUpTo || null)) return { ok: false, reason: 'followUpTo-mismatch' };
  return { ok: true, reason: 'confirmed' };
}

function ledgerRows(ledger) {
  return Object.values(ledger?.items || {});
}

/** The rows this runner leaves open: every ledger row still `running` (taken, `[blocked]` included). */
export function openItems(ledger) {
  return ledgerRows(ledger).filter((r) => r.state === 'running');
}

// The ledger row a dispatch id refers to: the row for that item, or the
// newest row of the lineage it started. Every item handed to a subagent has a
// row, so this keys on all of them (Simple Dispatcher's followup.js matches
// on the lineage's step id OR the current itemId for the same reason).
function findRow(ledger, dispatchId) {
  const direct = ledger?.items?.[dispatchId];
  if (direct) return direct;
  const lineage = ledgerRows(ledger).filter((r) => stepIdOfRow(r) === dispatchId);
  return lineage.sort((a, b) => String(a.takenAt || '').localeCompare(String(b.takenAt || ''))).at(-1) || null;
}

/**
 * A follow-up continues the subagent that ran the item it names. A subagent
 * that finished (`done`) or was stopped (N4) can be continued; one lost to a
 * runner restart can't, and neither can an id the ledger never saw.
 */
export function resolveFollowUp(item, ledger) {
  if (!item.followUpTo) return { action: 'new' };
  const row = findRow(ledger, item.followUpTo);
  if (!row || !row.agentId || row.state === 'lost') {
    return {
      action: 'reject',
      // LIN-3451: Simple Dispatcher's text (followup.js), so a follow-up has one meaning in both runners.
      message: `[failed] No live session to resume for follow-up (original dispatch ${item.followUpTo} not found or already archived).`
    };
  }
  return { action: 'continue', agentId: row.agentId, stepId: stepIdOfRow(row) || row.itemId, fromItemId: item.followUpTo };
}

/**
 * Simple Dispatcher's halt meaning (LIN-3451, contract.json), per item.
 * Aborts flow under `pause` and `stop` (pacing.js never defers an abort).
 * `pause`: fresh items wait; a follow-up or wake flows, and one with no live
 * session is taken so it is closed with `[failed]` as SD does, not left queued.
 * `stop`: a fresh item or a follow-up that can resume is held; a follow-up with
 * no live session is taken so it is closed with `[failed]` as SD does (its stop
 * hold covers only a resumable follow-up, pacing.js:113), not left queued (LIN-3670).
 * Deliberate difference: an unknown mode leaves every item here, aborts
 * included; SD reads it as pause, so an abort still flows. It is a row in
 * contract.json with that reason (LIN-3630).
 */
export function haltAction(halt, item, ledger) {
  const mode = halt?.mode;
  if (!mode) return { decision: 'take', reason: 'no-halt' };
  if (mode !== 'pause' && mode !== 'stop') return { decision: 'leave', reason: `halt:${mode}` };
  if (item.abort) return { decision: 'take', reason: `halt:${mode}:abort-flows` };
  if (item.followUpTo) {
    const follow = resolveFollowUp(item, ledger).action;
    // `reject` is taken too: the take path posts SD's [failed] line (LIN-3451), under stop as well (LIN-3670).
    if (mode === 'pause' && follow === 'continue') return { decision: 'take', reason: 'halt:pause:follow-up-flows' };
    if (follow === 'reject') return { decision: 'take', reason: `halt:${mode}:follow-up-rejects` };
  }
  return { decision: 'leave', reason: `halt:${mode}` };
}

/**
 * LIN-3451: `item.repo` on a FRESH item. A directory with that exact name under
 * `root` is the repo (`repoDir`); no such directory is a `[failed]` the caller
 * posts. Returns null (no repo), `{ repoDir }` or `{ failed }`. A name with a
 * separator, `.` or `..` is refused so a repo can never point outside `root`.
 */
export function resolveRepo(item, root, { isDir = defaultIsDir } = {}) {
  const repo = item.repo;
  if (!repo) return null;
  const dir = path.join(root, repo);
  if (typeof repo === 'string' && path.basename(repo) === repo && repo !== '.' && repo !== '..' && isDir(dir)) {
    return { repoDir: dir };
  }
  return { failed: `[failed] Unknown repo "${repo}": no directory with that name under ${root}.` };
}

function defaultIsDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * LIN-3451: Simple Dispatcher's cap (feedback.js): over 2000 characters is cut
 * to 1997 plus `...` rather than refused. Harbour's 400 stays the backstop.
 * (The `decision` exception went with the DECISION: block, LIN-4541: Harbour refuses that kind 422, and a question is a
 * question record.)
 */
export function capFeedbackMessage(message) {
  if (typeof message !== 'string' || message.length <= MAX_FEEDBACK_MESSAGE_LENGTH) return message;
  return message.slice(0, MAX_FEEDBACK_MESSAGE_LENGTH - 3) + '...';
}

/**
 * Can the current runner token post on this row? Harbour accepts feedback on
 * a taken row only from the token that took it (`ownershipFilter`), so after a
 * re-login inside a live session the old token's rows are unpostable. A row
 * with no recorded token is treated as the current one's. No live token: no.
 */
export function canPost(row, currentTokenId) {
  if (!currentTokenId) return false;
  return !row.tokenId || row.tokenId === currentTokenId;
}

// Postability for the pure decisions below. Omitting `currentTokenId` keeps
// the plain "post everything" reading; the commands always pass it.
function postableFor(opts) {
  return (row) => !('currentTokenId' in (opts || {})) || canPost(row, opts.currentTokenId);
}

/**
 * A `stop` halt stops every running subagent, posts an `[aborted] … (stopped by
 * operator).` line on its row (Harbour reads [aborted] by prefix; the wording
 * is a cosmetic difference from SD's, tabled in contract.json), and keeps it in the ledger
 * as `stopped`, so a follow-up after the stop clears can continue it (N4).
 * A row the current token can't post on is still stopped and kept, and is
 * listed in `unposted` instead of posted (F2).
 *
 * LIN-3675: `opts.evidenceFor(row)` is the row's `dispatchEvidence` (read by the
 * `poll` command, so this stays pure). Harbour reads terminal markers last-wins, so a
 * row whose item is already settled there gets no `[aborted]` (it is listed in `settled`);
 * it is still stopped and kept as `stopped`. Anything else, unreadable included, posts as
 * before: the stop must take effect.
 */
export function haltSweep(halt, ledger, opts = {}) {
  const next = structuredClone(ledger || { items: {} });
  if (halt?.mode !== 'stop') return { posts: [], unposted: [], settled: [], stopAgents: [], ledger: next };
  const postable = postableFor(opts);
  const posts = [];
  const unposted = [];
  const settled = [];
  const stopAgents = new Set();
  for (const row of Object.values(next.items)) {
    if (row.state !== 'running') continue;
    if (settledEvidence(opts.evidenceFor?.(row))) {
      settled.push({ itemId: row.itemId });
      if (row.agentId) stopAgents.add(row.agentId);
      row.state = 'stopped';
      continue;
    }
    const post = {
      itemId: row.itemId,
      stepId: stepIdOfRow(row) || row.itemId,
      message: `[aborted] Cancelled running session ${row.itemId.slice(0, 8)} (stopped by operator).`
    };
    (postable(row) ? posts : unposted).push(post);
    if (row.agentId) stopAgents.add(row.agentId);
    row.state = 'stopped';
  }
  return { posts, unposted, settled, stopAgents: [...stopAgents], ledger: next };
}

/** Everything `pollDecision` checks before the `/prompt` read. `wait` uses this. */
export function preConfirmDecision(item, ctx) {
  const now = ctx.now ?? Date.now();
  const seen = Date.parse(ctx.otherConsumerLastSeenAt || '');
  if (Number.isFinite(seen) && now - seen < OTHER_CONSUMER_RECENT_MS) {
    return { decision: 'abort', reason: 'other-consumer' };
  }
  // LIN-3451: SD takes only cli/web (targets.js); no target means cli. Runner-wide, so every route.
  const target = item.target || 'cli';
  if (!SESSION_TARGETS.includes(target)) return { decision: 'leave', reason: `target:${target}` };
  const harness = harnessDecision(item);
  if (harness) return { decision: 'leave', reason: harness };
  const attribution = attributeItem(item, { ownerAccountId: ctx.ownerAccountId, wakeRoot: ctx.wakeRoot });
  if (!attribution.pass) return { decision: 'leave', reason: attribution.reason };
  if (credentialInProseRefusal(item)) return { decision: 'leave', reason: 'credential-in-prose' };
  const halt = haltAction(ctx.halt, item, ctx.ledger);
  if (halt.decision !== 'take') return halt;
  const expires = Date.parse(ctx.tokenExpiresAt || '');
  const fresh = !item.followUpTo && !item.abort;
  if (fresh && (!Number.isFinite(expires) || expires - now < FRESH_TAKE_MIN_TOKEN_LIFE_MS)) {
    return { decision: 'leave', reason: 'token-expiring' };
  }
  return { decision: 'take', reason: 'ok' };
}

/**
 * The poll-time decision, in order: another consumer (NB2) → harness (N2) →
 * owner attribution (Q4) → credential in prose (LIN-3211) → halt →
 * runner-token life (NB3) → prompt confirmation. `take`, `leave` (the item stays queued) or `abort` (stop the
 * runner).
 */
export function pollDecision(item, ctx) {
  const pre = preConfirmDecision(item, ctx);
  if (pre.decision !== 'take') return pre;
  const confirmed = confirmItem(item, ctx.promptRead);
  if (!confirmed.ok) return { decision: 'leave', reason: confirmed.reason };
  return { decision: 'take', reason: 'confirmed' };
}

/**
 * After take, the item must be the one poll confirmed. A mismatch (unreachable
 * in practice) closes with `[skipped] refused:`: terminal, never a wake, and
 * never `[failed]`.
 */
export function postTakeCheck(polled, taken) {
  const diffs = [];
  if (!taken || taken.id !== polled.id) diffs.push('id');
  else {
    if (promptDigest(taken.prompt) !== polled.promptSha256) diffs.push('prompt');
    if ((taken.followUpTo || null) !== (polled.followUpTo || null)) diffs.push('followUpTo');
    if ((taken.abort === true) !== (polled.abort === true)) diffs.push('abort');
    if ((taken.abortTo || null) !== (polled.abortTo || null)) diffs.push('abortTo');
    if ((taken.dispatchedBy ?? null) !== (polled.dispatchedBy ?? null)) diffs.push('dispatchedBy');
  }
  return diffs.length ? `[skipped] refused: taken item differs from the confirmed poll (${diffs.join(', ')})` : null;
}

/**
 * B5, Simple Dispatcher's ack-plus-child-post pair. Running target: stop it,
 * post the line on its row and ack on the abort row. Finished target: the ack
 * only, so a real completion is never overwritten. Unknown target: a failed
 * ack. Cascades arrive already expanded into plain abort rows.
 */
export function abortAction(abortItem, ledger, opts = {}) {
  const next = structuredClone(ledger || { items: {} });
  const postable = postableFor(opts);
  const to = abortItem.abortTo;
  const lineage = Object.values(next.items).filter((r) => r.itemId === to || stepIdOfRow(r) === to);
  if (!to || lineage.length === 0) {
    return { ack: `[failed] No session to abort (${to}).`, childPost: null, unpostedChild: null, stopAgent: null, ledger: next };
  }
  const running = lineage.find((r) => r.state === 'running');
  // LIN-3675: a running row whose item Harbour already settled (a [done] was posted, the row
  // never left `running`) gets no child [aborted]: it would override that finish (last-wins).
  // The subagent is still stopped and the row kept `stopped`; the ack reads as a finished session.
  if (running && settledEvidence(opts.evidenceFor?.(running))) {
    running.state = 'stopped';
    return {
      ack: `[aborted] Closed finished session ${to.slice(0, 8)} (settled).`,
      childPost: null, unpostedChild: null, settledChild: { itemId: running.itemId }, stopAgent: running.agentId || null, ledger: next
    };
  }
  if (running) {
    const line = `[aborted] Cancelled running session ${to.slice(0, 8)} (running).`;
    running.state = 'stopped';
    const child = { itemId: running.itemId, message: line, stepId: stepIdOfRow(running) || running.itemId };
    // F2: a target taken under an earlier runner token is still stopped and
    // acked, but its own row can't take the post: list it instead.
    return {
      ack: line,
      childPost: postable(running) ? child : null,
      unpostedChild: postable(running) ? null : child,
      stopAgent: running.agentId || null,
      ledger: next
    };
  }
  const phase = (lineage.find((r) => r.itemId === to) || lineage[0]).state;
  return { ack: `[aborted] Closed finished session ${to.slice(0, 8)} (${phase}).`, childPost: null, unpostedChild: null, stopAgent: null, ledger: next };
}

/**
 * B4 and NB3, run at startup before login replaces anything. Rows from THIS
 * runner session are live (a re-login inside a running session keeps every
 * subagent). From another session: a running/stopped row this token took
 * gets `[failed] runner restarted: subagent lost`; one another token took is
 * an orphan, listed with the honest copy; a finished one is marked lost so no
 * follow-up tries to continue a subagent that no longer exists.
 */
export function recoverAction(ledger, { currentTokenId, sessionId }) {
  const next = structuredClone(ledger || { items: {} });
  const out = { fail: [], orphans: [], lost: [], live: [] };
  for (const row of Object.values(next.items)) {
    if (sessionId && row.session === sessionId) {
      if (row.state === 'running' || row.state === 'stopped') out.live.push(row.itemId);
      continue;
    }
    if (row.state === 'running' || row.state === 'stopped') {
      if (currentTokenId && row.tokenId === currentTokenId) out.fail.push(row.itemId);
      else out.orphans.push(row.itemId);
      row.state = 'lost';
    } else if (row.state === 'done') {
      out.lost.push(row.itemId);
      row.state = 'lost';
    }
  }
  return { ...out, message: '[failed] runner restarted: subagent lost', orphanCopy: ORPHAN_COPY, ledger: next };
}

/**
 * The runner's own watchdog (there is no Simple Dispatcher reaper). Silence is
 * measured from the subagent's transcript, else from the take, so a row that
 * was taken but never handed to a subagent is caught too (F3). Activity after
 * a `[blocked]` clears it (`clear`), so a later second stall gets a second
 * `[blocked]`.
 */
export function watchdogAction(inflight, now, { stallMin = WATCHDOG_STALL_MIN, failMin = WATCHDOG_FAIL_MIN, transcriptMtime = null, evidence = null } = {}) {
  const taken = Date.parse(inflight.takenAt || '');
  const last = Math.max(Number.isFinite(transcriptMtime) ? transcriptMtime : -Infinity, Number.isFinite(taken) ? taken : -Infinity);
  if (!Number.isFinite(last)) return null;
  const silentMin = Math.floor((now - last) / 60_000);
  const blockedMs = Date.parse(inflight.blockedAt || '');
  const resumed = Number.isFinite(blockedMs) && Number.isFinite(transcriptMtime) && transcriptMtime > blockedMs;
  const blocked = Number.isFinite(blockedMs) && !resumed;
  const what = inflight.agentId
    ? `subagent ${inflight.agentId} silent for ${silentMin} min`
    : `no subagent took item ${inflight.itemId} (silent for ${silentMin} min)`;
  const raw = silentMin >= failMin ? 'fail' : silentMin >= stallMin && !blocked ? 'block' : null;
  if (raw && evidence) {
    // LIN-3669: evidence only reroutes a would-be stall, it never creates one. Harbour reads
    // terminal markers last-wins, so a late [failed] would override an earlier [done].
    if (evidence.dispatch === 'terminal' || evidence.dispatch === 'gone') return { action: 'settle', stop: true, message: null };
    if (evidence.finished) {
      if (blocked) return null; // the parent was woken by the first [blocked]; do not re-post every pass
      return { action: 'block', stop: false, finished: true, message: `[blocked] stalled: subagent ${inflight.agentId} finished but its outcome was never posted` };
    }
    // An unreadable read posts nothing terminal; the next pass retries. A [blocked] is not terminal.
    if (evidence.dispatch === 'unreadable' && raw === 'fail') return { action: 'defer', stop: false, message: null };
  }
  if (raw === 'fail') return { action: 'fail', stop: true, message: `[failed] stalled: ${what}` };
  if (raw === 'block') return { action: 'block', stop: false, message: `[blocked] stalled: ${what}` };
  if (resumed) return { action: 'clear', stop: false, message: null };
  return null;
}

/**
 * One watchdog pass over the ledger's running rows: each action, whether the
 * current token may post it (F2), and the ledger with `blockedAt` set or
 * cleared and failed or settled rows marked done. The caller posts only
 * `post: true`. `evidenceFor(row)` (LIN-3669) is the I/O the caller did first.
 */
export function watchdogSweep(ledger, now, { currentTokenId, transcriptMtimeFor = () => null, evidenceFor = () => null, stallMin, failMin } = {}) {
  const next = structuredClone(ledger || { items: {} });
  const actions = [];
  for (const row of Object.values(next.items)) {
    if (row.state !== 'running') continue;
    const w = watchdogAction(row, now, { stallMin, failMin, transcriptMtime: transcriptMtimeFor(row), evidence: evidenceFor(row) });
    if (!w) continue;
    if (w.action === 'clear') delete row.blockedAt;
    if (w.action === 'block') row.blockedAt = new Date(now).toISOString();
    if (w.action === 'fail' || w.action === 'settle') row.state = 'done';
    actions.push({
      itemId: row.itemId, agentId: row.agentId || null, stepId: stepIdOfRow(row) || row.itemId,
      action: w.action, stop: w.stop, finished: w.finished === true, message: w.message, post: w.message != null && canPost(row, currentTokenId)
    });
  }
  return { actions, ledger: next };
}

/** The running rows whose time-based verdict is a stall: the only ones worth a Harbour read (LIN-3669). */
export function stallCandidates(ledger, now, { transcriptMtimeFor = () => null, stallMin, failMin } = {}) {
  return Object.values(ledger?.items || {}).filter((row) => {
    if (row.state !== 'running') return false;
    const w = watchdogAction(row, now, { stallMin, failMin, transcriptMtime: transcriptMtimeFor(row) });
    return w != null && (w.action === 'fail' || w.action === 'block');
  });
}

const OUTCOME_LINE = /^(DONE|FAILED|BLOCKED):/;

/**
 * True when a subagent transcript (Claude Code JSONL lines) ends with its closing-contract
 * outcome line (docs/runner-prompt.md §4): the last entry is an assistant text block whose
 * last non-empty line is `DONE:`, `FAILED:` or `BLOCKED:`. A trailing tool_use or user entry
 * means it is still working (LIN-3669).
 */
export function transcriptFinished(lines) {
  let last = null;
  for (const line of lines || []) {
    if (!line || !line.trim()) continue;
    try { last = JSON.parse(line); } catch { /* a torn or garbage line is not evidence */ }
  }
  if (!last || last.type !== 'assistant') return false;
  const blocks = last.message?.content;
  const block = Array.isArray(blocks) ? blocks.at(-1) : null;
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return false;
  const final = block.text.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
  return OUTCOME_LINE.test(final || '');
}

const TERMINAL_DISPATCH_STATUSES = new Set(['done', 'failed', 'aborted', 'closed']);

/**
 * What a `GET /api/proxy/dispatch/:id` read says about whether the item is settled
 * (LIN-3669). `skipped` is deliberately not terminal here: nothing ended (lib/dispatch-terminal.js).
 */
export function dispatchEvidence(res) {
  // LIN-3676: a 404 means Harbour dropped the item (for example it expired): there is nothing left
  // for a terminal post to land on or override, so it is its own kind. A thrown call and any
  // other non-200 stay `unreadable` (transient, defer).
  if (res && res.status === 404) return 'gone';
  if (!res || res.status !== 200 || !res.json) return 'unreadable';
  return TERMINAL_DISPATCH_STATUSES.has(res.json.status) ? 'terminal' : 'open';
}

/** LIN-3675/LIN-3676: Harbour already settled the item (`terminal`) or dropped it (`gone`): post nothing on it. */
export function settledEvidence(evidence) {
  return evidence === 'terminal' || evidence === 'gone';
}

/** The five token fields a request record carries. */
export const TRANSCRIPT_TOKEN_FIELDS = Object.freeze([
  'inputTokens', 'outputTokens', 'cacheCreationInputTokens', 'cacheCreation1hInputTokens', 'cacheReadInputTokens'
]);

/**
 * The per-message fold behind transcriptRequestRecords, its only caller. Each assistant line with a
 * `usage` object is folded into the entry `keyOf(message, entry)` names; a falsy key skips the line,
 * so the caller decides what is skipped before it is keyed. An entry's first line sets its `at` (when
 * non-empty) and its `model` (when a non-empty string); a later line with a model does not change it,
 * so a first line with no model leaves the entry with none. Each token field keeps the MAX across the
 * entry's lines (a streamed message repeats its id while its usage grows; LIN-3212).
 * Returns `{ byMessage: Map<key, folded> }`, in first-seen order.
 */
function foldTranscriptMessages(lines, keyOf) {
  const byMessage = new Map();
  for (const line of lines || []) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || entry.type !== 'assistant') continue;
    const message = entry.message;
    const usage = message && message.usage;
    if (!usage || typeof usage !== 'object') continue;
    const key = keyOf(message, entry);
    if (!key) continue;
    let folded = byMessage.get(key);
    if (!folded) {
      folded = {};
      if (typeof entry.timestamp === 'string' && entry.timestamp) folded.at = entry.timestamp;
      if (typeof message.model === 'string' && message.model) folded.model = message.model;
      byMessage.set(key, folded);
    }
    const keepMax = (field, value) => { if (Number.isFinite(value)) folded[field] = Math.max(folded[field] ?? -Infinity, value); };
    keepMax('inputTokens', usage.input_tokens);
    keepMax('outputTokens', usage.output_tokens);
    keepMax('cacheCreationInputTokens', usage.cache_creation_input_tokens);
    keepMax('cacheCreation1hInputTokens', usage.cache_creation?.ephemeral_1h_input_tokens);
    keepMax('cacheReadInputTokens', usage.cache_read_input_tokens);
  }
  return { byMessage };
}

/** Claude Code's model label on a message it wrote itself (no model request, no bill). */
export const SYNTHETIC_MODEL = '<synthetic>';

/**
 * LIN-4202 (LIN-4195 piece 5, D12): one per-request usage record per model request in one
 * subagent transcript, for POST /api/proxy/runner/usage/:id. The records follow Simple Dispatcher's
 * walkRequestRecords (request-usage.js), the reference: the contract's `fold` rows pin this output to
 * it (LIN-4475). Per request, kept through foldTranscriptMessages:
 *  - a `<synthetic>` usage line is skipped BEFORE it is keyed, whatever its token counts say and
 *    whether or not it has an id, and counted in `skipped.synthetic`: Claude Code wrote it, nothing
 *    was billed, and it cannot take a request's key or model;
 *  - the key is the line's `message.id`; a line without one falls back to the line's own top-level
 *    `requestId` (LIN-4195 review note 8). A line with neither is SKIPPED and counted in
 *    `skipped.noId`: an invented per-line id would not be stable if the transcript were rewritten,
 *    so a re-post could double count;
 *  - the model and `at` are the first non-synthetic line's: a request whose first line names no model
 *    has none, even when a later line names one;
 *  - an all-zero request is skipped (Harbour would accept and not store it), `skipped.zero`.
 * The `skipped` counters have different units: `noId` and `synthetic` count LINES (a streamed
 * `<synthetic>` message spread over three lines adds 3), `zero` counts REQUESTS (one per all-zero key).
 * Each record carries `harness`, `agent` (the subagent id), `model` and `at` when known, and the five
 * token fields (absent ones as 0). The records are complete for the transcript as it stands, so
 * posting them again is safe: Harbour keeps the largest value of each field per requestId, and a
 * smaller or equal re-post changes nothing.
 */
export function transcriptRequestRecords(lines, { agent } = {}) {
  const skipped = { noId: 0, synthetic: 0, zero: 0 };
  const { byMessage } = foldTranscriptMessages(lines, (message, entry) => {
    if (message.model === SYNTHETIC_MODEL) { skipped.synthetic++; return null; }
    if (typeof message.id === 'string' && message.id) return message.id;
    if (typeof entry.requestId === 'string' && entry.requestId) return entry.requestId;
    skipped.noId++;
    return null;
  });
  const records = [];
  for (const [key, folded] of byMessage) {
    const tokens = Object.fromEntries(TRANSCRIPT_TOKEN_FIELDS.map((f) => [f, Number.isFinite(folded[f]) ? folded[f] : 0]));
    if (TRANSCRIPT_TOKEN_FIELDS.every((f) => tokens[f] === 0)) { skipped.zero++; continue; }
    records.push({
      requestId: key,
      harness: RUNNER_HARNESS,
      ...(agent ? { agent } : {}),
      ...(folded.model ? { model: folded.model } : {}),
      ...(folded.at ? { at: folded.at } : {}),
      ...tokens
    });
  }
  return { records, skipped };
}

/** POST /api/proxy/runner/usage/:id takes at most this many records per call (LIN-4198). */
export const USAGE_RECORDS_PER_CALL = 100;

/**
 * Post records to the runner-token usage route in batches of USAGE_RECORDS_PER_CALL.
 * `send(batch)` resolves `{status, json}`. Never throws: a record failure is reported in the
 * result, not raised.
 *  - 200: `json.applied` / `json.rejected` are collected. A rejected record is permanent
 *    (Harbour judged it, e.g. over the 2M prompt bound), so it is reported, never resent.
 *  - 404: the row is not (or no longer) taken by this token (the feedback ownership rule).
 *    Every later batch would 404 too, so posting stops (`notTaken: true`).
 *  - anything else, or a throw: that batch was not acknowledged; the next batches are still
 *    tried. Running `usage` again re-posts the whole transcript, which is safe.
 */
export async function postRequestRecords(records, send) {
  const out = { posted: 0, applied: 0, rejected: [], failedBatches: 0, notTaken: false, errors: [] };
  for (let i = 0; i < records.length; i += USAGE_RECORDS_PER_CALL) {
    const batch = records.slice(i, i + USAGE_RECORDS_PER_CALL);
    let r;
    try { r = await send(batch); } catch (err) {
      out.failedBatches++;
      out.errors.push(String(err && err.message || err).slice(0, 300));
      continue;
    }
    if (r.status === 404) { out.notTaken = true; break; }
    if (r.status !== 200) {
      out.failedBatches++;
      out.errors.push(`HTTP ${r.status}`);
      continue;
    }
    out.posted += batch.length;
    out.applied += Array.isArray(r.json?.applied) ? r.json.applied.length : 0;
    if (Array.isArray(r.json?.rejected)) out.rejected.push(...r.json.rejected);
  }
  return out;
}


// ─── A run's words (LIN-4561) ────────────────────────────────────────────────
//
// A runner-kit run is a Claude Code subagent, and its words are the assistant `text` blocks of its own
// transcript (`agent-<id>.jsonl`). The kit sends them to Harbour while the subagent works, as feedback of
// the kind that speaks for the run (WORDS_KIND), on the row the subagent is running: `wait` sends on every
// poll, and `usage` / `feedback` flush what is left before the run's recap and marker. Text only: thinking,
// tool calls and Claude Code's `<synthetic>` filler are never sent.
//
// Each word is sent once and in order, the same contract as Simple Dispatcher's one owner of a run's words
// (assistant-text-outbox.js, LIN-4557), held by this kit's own code because the kit is self-contained:
//  - a saved queue per subagent (`words/<agentId>.json`, beside the ledger, not in it: the ledger is
//    rewritten whole by every command, with no lock) holds each post with its key until Harbour acknowledges it;
//  - the key comes from the block's place in the transcript (`wordKey`), so a retry, a restart or a lost
//    queue file sends the same key, and Harbour's keyed append (LIN-4556) stores it once;
//  - what to send is planned under a lock file (`words/<agentId>.lock`, created exclusively, with a lease),
//    and only the lock's holder sends, so a `wait` and a `usage` running at once never both send a block;
//  - only complete transcript lines are read (`completeLines`): a line still being written waits for the next pass.
// The cursor is per subagent, not per item, because a follow-up item continues the same subagent and its
// transcript: the earlier item's words stay on the earlier row, and only what follows goes to the new one.
// `wordsBody` is the one place the kind is put on a post; tests/unit/lin-4561-runner-kit-words-census.test.js
// fails on any other.

export const WORDS_KIND = 'assistant-text';
// Leaves 100 characters under the 2000-character cap for the `(assistant-text i/n)` head, as Simple Dispatcher does.
export const WORDS_CHUNK = MAX_FEEDBACK_MESSAGE_LENGTH - 100;
// Longer than one post can take, so a live holder renews in time; a holder that died is taken over after it.
export const WORDS_LEASE_MS = 60 * 1000;
// How long `usage` and `feedback` wait for another sender's lock before leaving their words queued for `wait`.
export const WORDS_LOCK_WAIT_MS = 3 * 1000;
// A pass sends for at most this long; the rest waits for the next poll.
export const WORDS_BUDGET_MS = 10 * 1000;
const WORDS_LOCK_POLL_MS = 25;
const WORDS_QUEUE_CAP = 1000;
const WORDS_REJECTED_CAP = 20;
const KEY_UNSAFE = /[^A-Za-z0-9._:/-]/g;

/** True for the kind the kit's sender owns; `feedback` refuses it (the open point LIN-4561 settled). */
export function isWordsKind(kind) {
  return kind === WORDS_KIND;
}

/** The transcript's complete lines: a last line with no newline yet is still being written, so it is left out. */
export function completeLines(text) {
  const s = typeof text === 'string' ? text : '';
  const end = s.lastIndexOf('\n');
  return end === -1 ? [] : s.slice(0, end).split('\n');
}

/**
 * The assistant text blocks of `lines` at or past `from`, in transcript order: `{ lineIndex, blockIndex,
 * uuid, text }`. A line that is not JSON, not an assistant message, or a `<synthetic>` one is skipped, and
 * so is every block that is not non-empty text (thinking, tool_use).
 */
export function transcriptWords(lines, from = 0) {
  const blocks = [];
  const list = Array.isArray(lines) ? lines : [];
  for (let i = Math.max(0, from); i < list.length; i++) {
    let entry;
    try { entry = JSON.parse(list[i]); } catch { continue; }
    const msg = entry && entry.type === 'assistant' ? entry.message : null;
    if (!msg || msg.model === '<synthetic>' || !Array.isArray(msg.content)) continue;
    msg.content.forEach((block, j) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) return;
      blocks.push({ lineIndex: i, blockIndex: j, uuid: typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null, text: block.text.trim() });
    });
  }
  return blocks;
}

/** `text` in pieces of at most `size` characters, cut after whitespace where it can be; joined, they are `text`. */
export function chunkWords(text, size = WORDS_CHUNK) {
  const out = [];
  let rest = String(text);
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const ws = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    const cut = ws > size / 2 ? ws + 1 : size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return out;
}

/** The key of one chunk of one block: `rk:<agent>:<line uuid, else L<line index>>:<block>:<chunk>`. Harbour's key characters, at most 128. */
export function wordKey(agentId, block, chunk) {
  const agent = String(agentId).replace(KEY_UNSAFE, '-').slice(0, 48);
  const at = block.uuid ? block.uuid.replace(KEY_UNSAFE, '-').slice(0, 48) : `L${block.lineIndex}`;
  return `rk:${agent}:${at}:${block.blockIndex}:${chunk}`;
}

/**
 * Pure. Queue the blocks of `lines` past the saved cursor for the row `itemId`, and move the cursor to the end
 * of the complete lines. Returns `{ words, added }`; `words` is the new saved state ({ cursor, queue, rejected? }).
 * A queue over WORDS_QUEUE_CAP (every post failing for a long time) drops its oldest posts and counts them in
 * `overflow`, so the loss is on disk and in the command's result, never silent.
 */
export function planWords(words, lines, { agentId, itemId, stepId }) {
  const prev = words && typeof words === 'object' ? words : {};
  const cursor = Number.isInteger(prev.cursor) && prev.cursor > 0 ? prev.cursor : 0;
  const list = Array.isArray(lines) ? lines : [];
  let queue = Array.isArray(prev.queue) ? [...prev.queue] : [];
  let added = 0;
  for (const block of transcriptWords(list, cursor)) {
    const chunks = chunkWords(block.text);
    chunks.forEach((chunk, i) => {
      const message = chunks.length > 1 ? `(assistant-text ${i + 1}/${chunks.length})\n${chunk}` : chunk;
      queue.push({ key: wordKey(agentId, block, i + 1), itemId, stepId: stepId || itemId, message });
      added++;
    });
  }
  let overflow = prev.overflow || 0;
  if (queue.length > WORDS_QUEUE_CAP) {
    overflow += queue.length - WORDS_QUEUE_CAP;
    queue = queue.slice(queue.length - WORDS_QUEUE_CAP);
  }
  return {
    words: { ...prev, cursor: Math.max(cursor, list.length), queue, ...(overflow ? { overflow } : {}) },
    added
  };
}

/** The feedback body of one queued word: the one place the kit puts WORDS_KIND on a post. */
export function wordsBody(entry) {
  return { message: capFeedbackMessage(entry.message), kind: WORDS_KIND, stepId: entry.stepId, key: entry.key };
}

/**
 * What a reply means for a queued word, as Simple Dispatcher's owner reads it (contract area `keyed-feedback`):
 * a 2xx (a `duplicate: true` included) acknowledges it; a 404 is final (the row is gone or not this token's);
 * no reply, 408, 429 or a 5xx keeps it queued for the next pass; any other 4xx can never succeed, so it is set
 * aside as `rejected`, kept for inspection, and the words behind it go on.
 */
export function classifyWordsReply(status) {
  if (status >= 200 && status < 300) return 'ack';
  if (status === 404) return 'gone';
  if (status === undefined || status === null || status === 408 || status === 429 || (status >= 500 && status <= 599)) return 'retry';
  return 'rejected';
}

// LIN-3857 (D3): the subagent model aliases the kit maps. `fable` is deliberately NOT here: whether
// Claude Code's Task tool takes it is settled by a recorded runner-kit run, not by reading code, and
// that run needs a live paid model call. Until one is recorded it inherits, and the note says so by
// name. Adding it later is a one-entry change here plus the recorded run.
export const SUBAGENT_MODEL_ALIASES = Object.freeze(['opus', 'sonnet', 'haiku']);

/**
 * NB5: the item's `model` is mapped onto the subagent's model alias (Claude
 * Code's Task tool takes `opus`, `sonnet` or `haiku`); anything else runs on
 * the session's own model. `effort` has no per-subagent control, so it is not
 * applied. Either way the usage records report the realised model.
 *
 * LIN-3857: `dropped` is true when something the item asked for was not
 * applied (an effort, or a model with no alias), so `take` can say so on the
 * item and not only in the note it hands the runner session.
 */
export function subagentModelFor(item) {
  const requested = typeof item.model === 'string' ? item.model.toLowerCase() : '';
  const alias = SUBAGENT_MODEL_ALIASES.find((a) => requested.includes(a)) || null;
  const modelNote = alias
    ? `subagent model: ${alias}`
    : `subagent model: inherit (runner session's own)${requested ? `; "${item.model}" is not a mapped Task-tool alias` : ''}`;
  return {
    model: alias,
    effort: null,
    dropped: Boolean(item.effort) || (Boolean(requested) && !alias),
    note: `${modelNote}; effort ${item.effort ? `"${item.effort}" ` : ''}not applied (no per-subagent control); the usage records report the realised model`
  };
}

export function handoffMessage(itemId, agentId, continuedFrom) {
  return `[handoff] item ${itemId} → subagent ${agentId} (${continuedFrom ? `continued from ${continuedFrom}` : 'new'})`;
}

/**
 * NB1: every runner post carries the lineage's `stepId` (the subagent's
 * first item), so wakes and follow-ups join one lineage.
 */
export function feedbackBody(ledger, itemId, kind, message) {
  const row = ledger?.items?.[itemId];
  return { message, kind, stepId: stepIdOfRow(row) || itemId };
}

/**
 * The /runner credential block (S4): `key: value` lines, list bullets,
 * bold keys and backticks tolerated. A bare token on its own is the bootstrap.
 *
 * LIN-3496 — this is the one reader of the block, and it does the joining. A
 * rehearsal (LIN-2953) pasted the block with a line broken inside a key
 * (`- ownerAccountI` / `d: ...`) and the kit logged in with a lost id.
 *  - Start: the first line that starts a field; the heading and blank lines
 *    above it are ignored.
 *  - Field start: a line that matches a known key, or has no colon and matches
 *    one when joined with the next line (a key broken before its colon). One
 *    line of lookahead on purpose: a prefix test (`base...`) would cut a
 *    base64url token that wraps onto a line beginning `base`/`boot`. A key
 *    broken over three or more lines is not repaired.
 *  - Join: any other non-blank line continues the field above it, with nothing
 *    between (trim the upper end, the lower start): the break may be mid-word.
 *  - End: the first blank line after the start, so the prose the served block
 *    carries under its keys is not glued onto the last value.
 *  - CRLF is tolerated; the first occurrence of a key wins; a key whose value
 *    is still empty after joining is not set.
 */
const CREDENTIAL_KEYS = {
  baseurl: 'baseUrl', base: 'baseUrl', urlkey: 'urlKey', owneraccountid: 'ownerAccountId', owner: 'ownerAccountId',
  bootstrap: 'bootstrap', bootstraptoken: 'bootstrap', expiresat: 'expiresAt'
};
const CREDENTIAL_FIELD = /^\s*(?:[-*]\s*)?\**`?([A-Za-z]+)`?\**\s*:\s*(.*?)\s*$/;

function startsCredentialField(line, next) {
  const m = line.match(CREDENTIAL_FIELD);
  if (m) return Boolean(CREDENTIAL_KEYS[m[1].toLowerCase()]);
  if (line.includes(':') || next === undefined || !next.trim()) return false;
  const joined = (line.trimEnd() + next.trimStart()).match(CREDENTIAL_FIELD);
  return Boolean(joined && CREDENTIAL_KEYS[joined[1].toLowerCase()]);
}

export function parseCredentialBlock(text) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  const fields = [];
  let started = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (started && !line.trim()) break;
    if (startsCredentialField(line, lines[i + 1])) {
      started = true;
      fields.push(line);
    } else if (started) {
      fields[fields.length - 1] = fields[fields.length - 1].trimEnd() + line.trimStart();
    }
  }
  for (const field of fields) {
    const m = field.match(CREDENTIAL_FIELD);
    if (!m) continue;
    const key = CREDENTIAL_KEYS[m[1].toLowerCase()];
    const value = m[2].replace(/^`+|`+$/g, '').trim();
    if (key && value && !out[key]) out[key] = value;
  }
  if (!out.bootstrap) {
    const bare = String(text || '').trim();
    if (bare && !/\s/.test(bare)) out.bootstrap = bare;
  }
  return out;
}

// ─── State on disk ───────────────────────────────────────────────────────────

function defaultHome() {
  return path.join(os.homedir(), '.harbour-runner');
}

function resolveUrlKey(home, flag) {
  if (flag) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(flag)) throw new Error('invalid --url-key');
    return flag;
  }
  let dirs = [];
  try {
    dirs = fs.readdirSync(home, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(home, d.name, 'runner.json')))
      .map((d) => d.name);
  } catch { /* no home yet */ }
  if (dirs.length === 1) return dirs[0];
  throw new Error(dirs.length ? `several workspaces are set up (${dirs.join(', ')}); pass --url-key` : 'no workspace set up yet; run login first');
}

function runnerPaths(home, urlKey) {
  const dir = path.join(home, urlKey);
  return {
    dir,
    token: path.join(dir, 'runner.token'),
    state: path.join(dir, 'runner.json'),
    ledger: path.join(dir, 'ledger.json'),
    poll: path.join(dir, 'poll.json'),
    waitSeen: path.join(dir, 'wait-seen.json'),
    heartbeat: path.join(dir, 'runner.heartbeat'),
    // LIN-4561: each subagent's queued words and the lock its one sender holds.
    words: path.join(dir, 'words')
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function touch(file) {
  ensurePrivateDir(path.dirname(file));
  const t = new Date();
  try { fs.utimesSync(file, t, t); } catch { fs.writeFileSync(file, '', { mode: 0o600 }); }
}

function findTranscript(root, agentId) {
  const name = `agent-${agentId}.jsonl`;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) if (e.isFile() && e.name === name) return path.join(dir, e.name);
    if (depth <= 0) return null;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const hit = walk(path.join(dir, e.name), depth - 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root, 4);
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

// ─── A run's words on disk: the lock and the sender (LIN-4561) ───────────────

function wordsFiles(wordsDir, agentId) {
  const name = String(agentId).replace(/[^A-Za-z0-9._-]/g, '-');
  return { file: path.join(wordsDir, `${name}.json`), lock: path.join(wordsDir, `${name}.lock`) };
}

/**
 * Take the lock if it is free or its lease has passed. Created exclusively (`wx`), so two takers of a free lock
 * cannot both win. A lock whose lease has passed (its holder died) is moved aside by rename, which only one taker
 * can do, and then created afresh; a fresh lock moved aside by a racing taker is put back and this taker loses.
 * A lock that cannot be read (its writer died mid-write) counts as held until its file is a lease old.
 */
function takeWordsLock(lock, me, now, leaseMs) {
  ensurePrivateDir(path.dirname(lock));
  const create = () => {
    try {
      fs.writeFileSync(lock, JSON.stringify({ by: me, until: now + leaseMs }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
  };
  if (create()) return true;
  const held = readJson(lock, null);
  const until = held && Number.isFinite(held.until) ? held.until : (mtimeOf(lock) ?? now) + leaseMs;
  if (until > now) return false;
  const aside = `${lock}.${me}.stale`;
  try { fs.renameSync(lock, aside); } catch { return false; }
  const moved = readJson(aside, null);
  fs.rmSync(aside, { force: true });
  if (moved && Number.isFinite(moved.until) && moved.until > now) {
    try { fs.writeFileSync(lock, JSON.stringify(moved), { flag: 'wx', mode: 0o600 }); } catch { /* its taker re-took it */ }
    return false;
  }
  return create();
}

function holdsWordsLock(lock, me) {
  const held = readJson(lock, null);
  return Boolean(held && held.by === me);
}

function renewWordsLock(lock, me, now, leaseMs) {
  if (holdsWordsLock(lock, me)) writeJson(lock, { by: me, until: now + leaseMs });
}

function releaseWordsLock(lock, me) {
  if (holdsWordsLock(lock, me)) fs.rmSync(lock, { force: true });
}

/**
 * Send one subagent's words: take its lock (waiting up to `lockWaitMs` for another sender), queue the transcript's
 * new blocks for `row` (when given), then send the queue head by head until it is empty, a post must wait for the
 * next pass, or `deadlineAt` passes. Every read and write of the queue happens while holding the lock. Never throws
 * on a failed post. Returns `{ queued, sent, outcome }`: outcome is `drained`, `busy` (another sender holds the
 * lock: the words stay queued for it or the next pass), `retry`, `budget` or `idle` (nothing to send).
 */
async function relayWords({ wordsDir, agentId, row = null, transcriptFile = null, send, now = Date.now, lockWaitMs = 0, leaseMs = WORDS_LEASE_MS, deadlineAt = Infinity }) {
  const { file, lock } = wordsFiles(wordsDir, agentId);
  const me = `${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  const waitUntil = now() + lockWaitMs;
  while (!takeWordsLock(lock, me, now(), leaseMs)) {
    if (now() >= waitUntil) return { queued: 0, sent: 0, outcome: 'busy' };
    await new Promise((r) => setTimeout(r, WORDS_LOCK_POLL_MS));
  }
  let queued = 0;
  let sent = 0;
  const rejected = [];
  let dropped = 0;
  try {
    let words = readJson(file, {});
    if (row && transcriptFile) {
      let text = '';
      try { text = fs.readFileSync(transcriptFile, 'utf8'); } catch { /* not written yet: nothing new */ }
      const plan = planWords(words, completeLines(text), { agentId, itemId: row.itemId, stepId: stepIdOfRow(row) });
      if (plan.added || plan.words.cursor !== words.cursor) {
        words = plan.words;
        writeJson(file, words);
      }
      queued = plan.added;
    }
    let outcome = 'drained';
    while (Array.isArray(words.queue) && words.queue.length) {
      if (now() >= deadlineAt) { outcome = 'budget'; break; }
      const entry = words.queue[0];
      let status;
      try { status = (await send(entry)).status; } catch { status = undefined; }
      const verdict = classifyWordsReply(status);
      words = readJson(file, words); // the holder is the only writer; re-read keeps the file the one truth
      if (verdict === 'retry') {
        const head = words.queue[0];
        if (head && head.key === entry.key) { head.attempts = (head.attempts || 0) + 1; head.lastStatus = status ?? 'no reply'; }
        writeJson(file, words);
        outcome = 'retry';
        break;
      }
      if (verdict === 'ack') {
        sent++;
        words.queue = words.queue.filter((e) => e.key !== entry.key);
      } else if (verdict === 'rejected') {
        rejected.push({ key: entry.key, status });
        words.queue = words.queue.filter((e) => e.key !== entry.key);
        words.rejected = [...(words.rejected || []), { ...entry, status }].slice(-WORDS_REJECTED_CAP);
      } else {
        // gone: the row is no longer this token's or no longer taken. Its words can never land; the queue for any
        // other row (a follow-up continuing this subagent) goes on.
        const before = words.queue.length;
        words.queue = words.queue.filter((e) => e.itemId !== entry.itemId);
        dropped += before - words.queue.length;
      }
      writeJson(file, words);
      renewWordsLock(lock, me, now(), leaseMs);
    }
    return { queued, sent, outcome, ...(rejected.length ? { rejected } : {}), ...(dropped ? { dropped } : {}) };
  } finally {
    releaseWordsLock(lock, me);
  }
}

/** The subagents with words still queued (a finished run's included), from the words directory. */
function agentsWithQueuedWords(wordsDir) {
  let names = [];
  try { names = fs.readdirSync(wordsDir).filter((f) => f.endsWith('.json')); } catch { return []; }
  return names
    .filter((f) => { const w = readJson(path.join(wordsDir, f), null); return Array.isArray(w?.queue) && w.queue.length > 0; })
    .map((f) => f.slice(0, -'.json'.length));
}

// ─── Harbour I/O ─────────────────────────────────────────────────────────────

const CREDENTIAL_REJECTED = 'credential-rejected';

function client({ baseUrl, token, fetchImpl = fetch }) {
  const call = async (method, route, body) => {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual'
      });
    } catch (err) {
      // LIN-3495: a call that fails before any reply names the cause, not a bare `fetch failed`. Routes carry no token.
      throw new Error(`${method} ${route} failed: ${describeConnectFailure(err)}`);
    }
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    // LIN-3667: `code` marks this 401 so waitLoop tells it from a failed connect without matching message text.
    if (res.status === 401) throw Object.assign(new Error('the runner credential was rejected (expired or revoked): mint a new one on /runner and run login'), { code: CREDENTIAL_REJECTED });
    return { status: res.status, json };
  };
  return {
    poll: () => call('GET', '/api/proxy/runner/poll'),
    take: (id) => call('POST', `/api/proxy/runner/take/${id}`),
    feedback: (id, body) => call('POST', `/api/proxy/runner/feedback/${id}`, body),
    // LIN-4202: per-request usage records (LIN-4198's runner-token intake), `{records}` ≤ 100.
    runnerUsage: (id, records) => call('POST', `/api/proxy/runner/usage/${id}`, { records }),
    promptRead: (id) => call('GET', `/api/proxy/dispatch/${id}/prompt`),
    watch: (id) => call('GET', `/api/proxy/dispatch/${id}`)
  };
}

function assertBase(base) {
  let u;
  try { u = new URL(base); } catch { throw new Error('invalid baseUrl'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) return u.origin;
  throw new Error('the Harbour base must be https (http only for loopback)');
}

// The broker's environment is deliberately minimal: no secrets. The one
// addition is NODE_EXTRA_CA_CERTS (LIN-3442): a cloud session's outbound HTTPS
// goes through a proxy with its own CA, which Node trusts only via that
// variable. It is a file path, not a secret; without it the broker's TLS to
// Harbour fails (SELF_SIGNED_CERT_IN_CHAIN) while the runner itself works.
export function brokerEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries({ PATH: env.PATH, HOME: env.HOME, NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS })
      .filter(([, v]) => v !== undefined)
  );
}

// Start the item's broker with its bootstrap on stdin; resolve its ready line.
function startItemBroker({ home, baseUrl, urlKey, itemId, bootstrap }) {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'broker.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'serve', '--base', baseUrl, '--url-key', urlKey, '--item', itemId, '--home', home], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      env: brokerEnv()
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('broker did not start')); }, 15_000);
    child.stdout.on('data', (c) => {
      out += c;
      if (!out.includes('\n')) return;
      clearTimeout(timer);
      try {
        const ready = JSON.parse(out.split('\n')[0]);
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve(ready);
      } catch (e) { reject(e); }
    });
    child.stderr.on('data', (c) => { err += c; });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`broker exited ${code}: ${err.trim()}`)); });
    child.stdin.end(`${bootstrap}\n`);
  });
}

function environmentPreamble(socket) {
  if (!socket) {
    return 'This item was dispatched without workspace API access. Run it without calling Harbour; no credential is available and none may be derived.';
  }
  return [
    `HARBOUR_LOCAL_BASE=http://${BROKER_HOST}`,
    `Every curl to $HARBOUR_LOCAL_BASE must add: --unix-socket ${socket}`,
    'No Authorization header: the local broker adds the credential. You never hold a token.'
  ].join('\n');
}

// ─── Commands ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      flags[a.slice(2)] = argv[i + 1];
      i++;
    } else positional.push(a);
  }
  return { positional, flags };
}

/**
 * Run one command. Returns the object the CLI prints. Injectable for tests:
 * `home`, `stdin`, `now`, `fetchImpl`, `transcriptRoot` and the wait timings.
 */
export async function runCommand(argv, deps = {}) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...args] = positional;
  const home = flags.home || deps.home || defaultHome();
  const now = deps.now || Date.now;
  const fetchImpl = deps.fetchImpl || fetch;
  const transcriptRoot = deps.transcriptRoot || path.join(os.homedir(), '.claude', 'projects');

  if (command === 'login') return login({ home, flags, stdin: deps.stdin ?? await readStdin(), fetchImpl, now });

  const urlKey = command === 'recover' ? (flags['url-key'] || resolveUrlKeyOrNull(home)) : resolveUrlKey(home, flags['url-key']);
  if (!urlKey) throw new Error('no workspace set up yet; pass --url-key or run login first');
  const p = runnerPaths(home, urlKey);
  const state = readJson(p.state, {});
  const creds = credentialStore({ file: p.token });
  const loadLedger = () => readJson(p.ledger, { items: {} });
  const saveLedger = (l) => writeJson(p.ledger, l);
  const api = () => {
    const token = creds.get();
    if (!token || !state.baseUrl) throw new Error('not logged in: run login with the /runner credential');
    return client({ baseUrl: state.baseUrl, token, fetchImpl });
  };
  const currentTokenId = () => {
    const token = creds.get();
    const expires = Date.parse(state.expiresAt || '');
    return token && Number.isFinite(expires) && expires > now() ? tokenFingerprint(token) : null;
  };
  const post = async (itemId, body) => {
    // LIN-3451: every post goes through the one cap, so no site can send an over-length message.
    const r = await api().feedback(itemId, { ...body, message: capFeedbackMessage(body.message) });
    if (r.status !== 200) throw new Error(`feedback on ${itemId} returned HTTP ${r.status}${r.status >= 500 ? ' (Harbour store unavailable; retry)' : ''}`);
  };
  const stopItemBroker = (itemId) => stopBroker({ home, urlKey, itemId }).catch(() => null);
  // LIN-4561: send one subagent's words (see relayWords). New blocks are queued only for a running row the current
  // token can post on (a row it cannot would answer 404); words already queued are sent whatever the row's state, so
  // a run that ended with words still queued is drained by the next `wait`.
  const wordsLockWaitMs = deps.wordsLockWaitMs ?? WORDS_LOCK_WAIT_MS;
  const relayWordsFor = (agentId, { lockWaitMs = 0, deadlineAt = Infinity, transcriptFile = null } = {}) => {
    const row = Object.values(loadLedger().items).filter((r) => r.agentId === agentId)
      .sort((a, b) => String(a.takenAt || '').localeCompare(String(b.takenAt || ''))).at(-1);
    const live = row && row.state === 'running' && canPost(row, currentTokenId()) ? row : null;
    return relayWords({
      wordsDir: p.words,
      agentId,
      row: live,
      transcriptFile: live ? (transcriptFile || findTranscript(transcriptRoot, agentId)) : null,
      send: (entry) => api().feedback(entry.itemId, wordsBody(entry)),
      now,
      lockWaitMs,
      deadlineAt
    });
  };

  switch (command) {
    case 'recover': {
      const session = flags.session || crypto.randomBytes(8).toString('hex');
      const before = loadLedger();
      const r = recoverAction(before, { currentTokenId: currentTokenId(), sessionId: flags.session || null });
      // LIN-3675: Harbour reads terminal markers last-wins, so read each candidate's dispatch
      // first. Terminal: settled locally, no post. Unreadable: no post and the row stays as it
      // was, so a later recover retries (a failure posted on a guess could override a [done]).
      const fail = [];
      const settled = [];
      const deferred = [];
      for (const itemId of r.fail) {
        let evidence;
        try { evidence = dispatchEvidence(await api().watch(itemId)); } catch { evidence = 'unreadable'; }
        if (settledEvidence(evidence)) {
          // The row stays `lost` (set by recoverAction): the restart killed its subagent, so a
          // follow-up must still be rejected rather than resume it (B4/NB3, review of LIN-3675).
          settled.push(itemId);
        } else if (evidence === 'unreadable') {
          r.ledger.items[itemId] = before.items[itemId];
          deferred.push(itemId);
        } else {
          await post(itemId, { message: r.message, kind: 'status', stepId: stepIdOfRow(r.ledger.items[itemId]) || itemId });
          fail.push(itemId);
        }
      }
      for (const itemId of [...fail, ...settled, ...r.orphans, ...r.lost]) await stopItemBroker(itemId);
      saveLedger(r.ledger);
      writeJson(p.state, { ...state, session });
      return {
        session, fail, orphans: r.orphans, lost: r.lost, live: r.live,
        ...(settled.length ? { settled } : {}), ...(deferred.length ? { deferred } : {}),
        ...(r.orphans.length ? { orphanCopy: r.orphanCopy } : {})
      };
    }

    case 'poll': {
      const c = api();
      const res = await c.poll();
      if (res.status !== 200) throw new Error(`poll returned HTTP ${res.status}`);
      const { items = [], halt = null, otherConsumerLastSeenAt = null } = res.json || {};
      let ledger = loadLedger();
      // LIN-3675: read Harbour for each running row before a stop's [aborted]; a throw is unreadable.
      const haltEvidence = new Map();
      if (halt?.mode === 'stop') {
        for (const row of Object.values(ledger.items || {})) {
          if (row.state !== 'running') continue;
          try { haltEvidence.set(row.itemId, dispatchEvidence(await c.watch(row.itemId))); } catch { haltEvidence.set(row.itemId, 'unreadable'); }
        }
      }
      const sweep = haltSweep(halt, ledger, { currentTokenId: currentTokenId(), evidenceFor: (row) => haltEvidence.get(row.itemId) });
      for (const s of sweep.posts) await post(s.itemId, { message: s.message, kind: 'status', stepId: s.stepId });
      for (const s of [...sweep.posts, ...sweep.unposted, ...sweep.settled]) await stopItemBroker(s.itemId);
      ledger = sweep.ledger;
      saveLedger(ledger);
      const decisions = [];
      const snapshots = {};
      let aborted = false;
      for (const it of items) {
        const base = { ownerAccountId: state.ownerAccountId, halt, ledger, otherConsumerLastSeenAt, now: now(), tokenExpiresAt: state.expiresAt };
        let wakeRoot = null;
        if (it.kind === 'wake' && it.dispatchedBy == null && it.followUpTo) {
          wakeRoot = wakeRootFrom(await c.watch(it.followUpTo));
        }
        let d = preConfirmDecision(it, { ...base, wakeRoot });
        if (d.decision === 'take') {
          const pr = it.abort ? null : await c.promptRead(it.id);
          d = pollDecision(it, { ...base, wakeRoot, promptRead: pr && pr.status === 200 ? pr.json : null });
        }
        if (d.decision === 'abort') aborted = true;
        decisions.push({
          id: it.id, decision: d.decision, reason: d.reason, kind: it.kind, promptName: it.promptName || null,
          issueIdentifier: it.issueIdentifier || null, followUpTo: it.followUpTo || null, abort: it.abort === true,
          abortTo: it.abortTo || null, harness: it.harness || null, model: it.model || null, effort: it.effort || null,
          apiAccess: Boolean(it.bootstrapToken)
        });
        if (d.decision === 'take') {
          snapshots[it.id] = {
            id: it.id, promptSha256: promptDigest(it.prompt), followUpTo: it.followUpTo || null,
            abort: it.abort === true, abortTo: it.abortTo || null, dispatchedBy: it.dispatchedBy ?? null
          };
        }
      }
      if (aborted) {
        for (const d of decisions) if (d.decision === 'take') { d.decision = 'leave'; d.reason = 'runner-aborted'; }
      }
      writeJson(p.poll, aborted ? {} : snapshots);
      writeJson(p.state, { ...state, lastHalt: halt ? halt.mode : null });
      return {
        halt, otherConsumerLastSeenAt, decisions,
        stopAgents: sweep.stopAgents,
        ...(sweep.unposted.length ? { unposted: sweep.unposted.map((u) => ({ itemId: u.itemId, reason: 'taken under an earlier runner credential; stopped here, left taken on Harbour' })) } : {}),
        ...(aborted ? { abort: true, message: 'Another consumer (a Simple Dispatcher?) polled this workspace recently. Stop this runner: two runners would race for the same items.' } : {})
      };
    }

    case 'take': {
      const [itemId] = args;
      if (!UUID_RE.test(itemId || '')) throw new Error('usage: take <itemId>');
      const snapshots = readJson(p.poll, {});
      const polled = snapshots[itemId];
      if (!polled) throw new Error(`${itemId} was not approved by the last poll; run poll first (refused items stay queued)`);
      const c = api();
      const res = await c.take(itemId);
      delete snapshots[itemId];
      writeJson(p.poll, snapshots);
      // LIN-3805: a 5xx is the dispatch store failing (retryable); only a 4xx means the item is taken or gone.
      if (res.status !== 200) throw new Error(`take returned HTTP ${res.status} (${res.status >= 500 ? 'Harbour store unavailable; retry take' : 'already taken, or gone'})`);
      const taken = res.json.item;
      let ledger = loadLedger();
      const refused = postTakeCheck(polled, taken);
      if (refused) {
        await post(itemId, { message: refused, kind: 'status', stepId: itemId });
        return { id: itemId, refused };
      }
      const tokenId = currentTokenId();
      if (taken.abort) {
        // LIN-3675: read the running target's dispatch first (a throw is unreadable: the abort stays authoritative).
        const abortRunning = Object.values(ledger?.items || {}).filter((r) => r.itemId === taken.abortTo || stepIdOfRow(r) === taken.abortTo).find((r) => r.state === 'running');
        let abortEvidence = null;
        if (abortRunning) { try { abortEvidence = dispatchEvidence(await api().watch(abortRunning.itemId)); } catch { abortEvidence = 'unreadable'; } }
        const a = abortAction(taken, ledger, { currentTokenId: tokenId, evidenceFor: () => abortEvidence });
        await post(itemId, { message: a.ack, kind: 'status', stepId: itemId });
        if (a.childPost) {
          await post(a.childPost.itemId, { message: a.childPost.message, kind: 'status', stepId: a.childPost.stepId });
        }
        const target = a.childPost || a.unpostedChild || a.settledChild;
        if (target) await stopItemBroker(target.itemId);
        saveLedger(a.ledger);
        return {
          id: itemId,
          abort: {
            ack: a.ack, stopAgent: a.stopAgent, target: taken.abortTo,
            ...(a.unpostedChild ? { unpostedChild: { itemId: a.unpostedChild.itemId, reason: 'taken under an earlier runner credential; stopped here, left taken on Harbour' } } : {})
          }
        };
      }
      const follow = resolveFollowUp(taken, ledger);
      if (follow.action === 'reject') {
        await post(itemId, { message: follow.message, kind: 'status', stepId: itemId });
        return { id: itemId, rejected: follow.message };
      }
      // LIN-3451: SD refuses an unknown repo only on a fresh item (it reaches `assess` after the
      // abort and follow-up routes), so the check sits here, after both.
      let repoDir = null;
      if (follow.action === 'new') {
        const repo = resolveRepo(taken, deps.cwd ?? process.cwd());
        if (repo?.failed) {
          await post(itemId, { message: repo.failed, kind: 'status', stepId: itemId });
          return { id: itemId, rejected: repo.failed };
        }
        repoDir = repo ? repo.repoDir : null;
      }
      let broker = null;
      if (taken.bootstrapToken) {
        // The row is already taken: a broker that can't start must close it
        // honestly rather than leave it `taken` with nothing running. The
        // error names the broker's status only, never the bootstrap.
        try {
          const ready = await startItemBroker({ home, baseUrl: state.baseUrl, urlKey, itemId, bootstrap: taken.bootstrapToken });
          broker = { socket: ready.socket, pid: ready.pid };
        } catch (err) {
          const failed = `[failed] runner could not start this item's broker (${String(err.message).replaceAll(taken.bootstrapToken, '[bootstrap]').slice(0, 300)})`;
          await post(itemId, { message: failed, kind: 'status', stepId: follow.action === 'continue' ? follow.stepId : itemId });
          return { id: itemId, failed };
        }
      }
      ledger = loadLedger();
      ledger.items[itemId] = {
        itemId,
        agentId: follow.action === 'continue' ? follow.agentId : null,
        stepId: follow.action === 'continue' ? follow.stepId : itemId,
        continuedFrom: follow.action === 'continue' ? follow.fromItemId : null,
        state: 'running',
        tokenId,
        session: state.session || null,
        takenAt: new Date(now()).toISOString(),
        socket: broker ? broker.socket : null
      };
      saveLedger(ledger);
      // LIN-3857 (D3): a dropped or inherited subagent model/effort is said on the item, not only in the
      // note handed to the runner session. The row is already taken, so a failed post must not fail the
      // take: it comes back as `noteError`, never silent. `[subagent]` matches neither the terminal nor
      // the wake parser (see the markers test).
      const subagent = subagentModelFor(taken);
      let noteError = null;
      if (subagent.dropped) {
        try { await post(itemId, feedbackBody(ledger, itemId, 'status', `[subagent] ${subagent.note}`)); } catch (err) { noteError = String(err.message).slice(0, 300); }
      }
      return {
        item: {
          id: taken.id, kind: taken.kind, promptName: taken.promptName || null, issueIdentifier: taken.issueIdentifier || null,
          followUpTo: taken.followUpTo || null, harness: taken.harness || null, model: taken.model || null, effort: taken.effort || null
        },
        handoff: follow.action === 'continue'
          ? { mode: 'continue', agentId: follow.agentId, continuedFrom: follow.fromItemId, stepId: follow.stepId }
          : { mode: 'new' },
        subagent,
        ...(noteError ? { noteError } : {}),
        ...(repoDir ? { repoDir } : {}),
        broker,
        environment: environmentPreamble(broker && broker.socket),
        prompt: taken.prompt
      };
    }

    case 'handoff': {
      const [itemId, agentId] = args;
      if (!itemId || !agentId) throw new Error('usage: handoff <itemId> <agentId>');
      const ledger = loadLedger();
      const row = ledger.items[itemId];
      if (!row) throw new Error(`${itemId} is not in the ledger; take it first`);
      row.agentId = agentId;
      saveLedger(ledger);
      const message = handoffMessage(itemId, agentId, row.continuedFrom);
      await post(itemId, feedbackBody(ledger, itemId, 'status', message));
      return { itemId, agentId, message };
    }

    case 'feedback': {
      const [itemId, kind = 'status', ...rest] = args;
      const message = rest.join(' ');
      if (!itemId || !message) throw new Error('usage: feedback <itemId> <kind> <message>');
      // LIN-4561: a run's words are sent by the kit itself, keyed and in order, from the subagent's transcript. A
      // hand-posted one would be unkeyed and out of order with them, and would be the runner session's words, not the run's.
      if (isWordsKind(kind)) throw new Error(`the kit sends a run's ${kind} itself, from its subagent's transcript (LIN-4561); post status or recap`);
      const ledger = loadLedger();
      const row = ledger.items[itemId];
      const tokenId = currentTokenId();
      if (row && row.tokenId && tokenId && row.tokenId !== tokenId) {
        throw new Error(`${itemId} was taken under an earlier runner credential; Harbour only accepts its feedback from that one (it stays taken)`);
      }
      // LIN-4561: the run's last words land before the session's recap and marker. A failed or busy flush leaves them
      // queued for the next `wait`; it never stops the marker.
      if (row && row.agentId) {
        try { await relayWordsFor(row.agentId, { lockWaitMs: wordsLockWaitMs }); } catch { /* queued for the next wait */ }
      }
      await post(itemId, feedbackBody(ledger, itemId, kind, message));
      if (row && TERMINAL_RE.test(message) && row.state === 'running') {
        row.state = 'done';
        saveLedger(ledger);
        await stopItemBroker(itemId);
      }
      return { itemId, kind, posted: true, ...(row ? { state: row.state, stepId: stepIdOfRow(row) } : {}) };
    }

    case 'usage': {
      const [agentId] = args;
      if (!agentId) throw new Error('usage: usage <agentId>');
      const ledger = loadLedger();
      const rows = Object.values(ledger.items).filter((r) => r.agentId === agentId)
        .sort((a, b) => String(a.takenAt || '').localeCompare(String(b.takenAt || '')));
      const row = rows.at(-1);
      if (!row) throw new Error(`no ledger row for subagent ${agentId}`);
      const file = flags.transcript || findTranscript(transcriptRoot, agentId);
      // LIN-4561: the subagent has finished: flush its last words first, waiting a bounded time for a `wait` that is
      // sending them; if it still holds the lock, the words stay queued and it (or the next `wait`) sends them.
      let words;
      try { words = await relayWordsFor(agentId, { lockWaitMs: wordsLockWaitMs, transcriptFile: file }); } catch (err) {
        words = { outcome: 'error', error: String(err && err.message || err).slice(0, 300) };
      }
      const lines = file ? fs.readFileSync(file, 'utf8').split('\n') : [];
      // LIN-4203 (LIN-4195 piece 6): the `[usage]` snapshot is no longer posted. The transcript goes up as
      // per-request records only (LIN-4202), which carry every figure the snapshot did.
      const { records: requestRecords, skipped } = transcriptRequestRecords(lines, { agent: agentId });
      const sent = await postRequestRecords(requestRecords, (batch) => api().runnerUsage(row.itemId, batch));
      return { itemId: row.itemId, agentId, transcript: file || null, records: { found: requestRecords.length, skipped, ...sent }, words };
    }

    case 'wait':
      return waitLoop({ deps, p, state, api, currentTokenId, loadLedger, saveLedger, post, stopItemBroker, transcriptRoot, now, relayWordsFor });

    case 'stop-broker': {
      const [itemId] = args;
      return stopBroker({ home, urlKey, itemId });
    }

    case 'ledger':
      return loadLedger();

    case 'open': {
      const open = openItems(loadLedger()).map((r) => ({ itemId: r.itemId, stepId: stepIdOfRow(r) || r.itemId }));
      return open.length ? { open, options: OPEN_OPTIONS_COPY } : { open };
    }

    case 'status': {
      const mtime = mtimeOf(p.heartbeat);
      const age = mtime == null ? null : now() - mtime;
      return {
        urlKey,
        loggedIn: Boolean(creds.get()),
        expiresAt: state.expiresAt || null,
        session: state.session || null,
        heartbeat: { ageMs: age, stale: isHeartbeatStale(mtime, now(), BROKER_STALE_MS, 0, { sleepGapMs: BROKER_SLEEP_GAP_MS }) }
      };
    }

    default:
      throw new Error('usage: runner.mjs recover|login|poll|wait|take|handoff|feedback|usage|stop-broker|ledger|open|status');
  }
}

function resolveUrlKeyOrNull(home) {
  try { return resolveUrlKey(home, null); } catch { return null; }
}

async function login({ home, flags, stdin, fetchImpl, now }) {
  const block = parseCredentialBlock(stdin);
  const baseUrl = assertBase(flags.base || block.baseUrl);
  const urlKey = flags['url-key'] || block.urlKey;
  const ownerAccountId = flags.owner || block.ownerAccountId;
  if (!urlKey || !/^[A-Za-z0-9_-]{1,64}$/.test(urlKey)) throw new Error('the credential block has no valid urlKey');
  if (!ownerAccountId) throw new Error('the credential block has no ownerAccountId; the runner can\'t tell the owner\'s items apart without it');
  if (!block.bootstrap) throw new Error('no bootstrap on stdin');
  let res;
  try {
    res = await fetchImpl(`${baseUrl}/api/proxy/token`, { method: 'POST', headers: { Authorization: `Bearer ${block.bootstrap}` }, redirect: 'manual' });
  } catch (err) {
    throw new Error(`login failed: ${describeConnectFailure(err)}`);
  }
  // LIN-3699: a 5xx is Harbour failing to check the bootstrap (it is still live, retry); every other status keeps "mint a new one".
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status} (${res.status >= 500 ? 'Harbour could not check the bootstrap; retry login' : 'a bootstrap works once and lives 1h; mint a new one on /runner'})`);
  const json = await res.json().catch(() => null);
  if (!json || typeof json.token !== 'string') throw new Error('login failed: no token in the response');
  const grants = Array.isArray(json.grants) ? json.grants : [];
  if (!grants.includes('take')) throw new Error('this credential has no take grant: it is not a runner credential');
  const p = runnerPaths(home, urlKey);
  credentialStore({ file: p.token }).set(json.token);
  const prior = readJson(p.state, {});
  const tokenId = tokenFingerprint(json.token);
  writeJson(p.state, {
    ...prior, baseUrl, urlKey, ownerAccountId, expiresAt: json.expiresAt || null, tokenId, grants,
    loggedInAt: new Date(now()).toISOString()
  });
  return { ok: true, urlKey, expiresAt: json.expiresAt || null, grants, tokenId };
}

// Pure: which of `ids` to report as work, given `seen` ({ id: reportedAtMs }).
// `next` is the file to write (entries older than the window dropped, reported
// ids stamped `now`), or null when nothing is reported and nothing is written.
export function debounceWork(ids, seen, now, windowMs) {
  const report = ids.filter((id) => !(typeof seen[id] === 'number' && now - seen[id] < windowMs));
  if (!report.length) return { report, next: null };
  const next = {};
  for (const [id, at] of Object.entries(seen)) {
    if (typeof at === 'number' && now - at < windowMs) next[id] = at;
  }
  for (const id of report) next[id] = now;
  return { report, next };
}

/** The last `bytes` of a file as lines; a cut first line is dropped so only whole lines are judged (LIN-3676). */
function readTailLines(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    fs.closeSync(fd);
  }
}

async function waitLoop({ deps, p, state, api, currentTokenId, loadLedger, saveLedger, post, stopItemBroker, transcriptRoot, now, relayWordsFor }) {
  const pollMs = deps.waitPollMs ?? WAIT_POLL_MS;
  const heartbeatMs = deps.waitHeartbeatMs ?? WAIT_HEARTBEAT_MS;
  const capMs = deps.waitCapMs ?? WAIT_CAP_MS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const started = now();
  let lastBeat = -Infinity;
  let lastPoll = -Infinity;
  const c = api();
  const evidenceTtlMs = deps.waitEvidenceTtlMs ?? WAIT_EVIDENCE_TTL_MS;
  const evidenceCache = new Map(); // itemId -> { at, evidence }
  while (true) {
    const t = now();
    if (t - lastBeat >= heartbeatMs) { touch(p.heartbeat); lastBeat = t; }
    if (t - started >= capMs) return { reason: 'cap' };
    if (t - lastPoll >= pollMs) {
      lastPoll = t;
      // LIN-4561: every poll sends the running subagents' new words, and drains words still queued for any subagent
      // (a finished one included), within one shared budget. Never ends the wait: a failure leaves them queued.
      const wordsDeadline = now() + WORDS_BUDGET_MS;
      const wordsAgents = new Set(Object.values(loadLedger().items).filter((r) => r.state === 'running' && r.agentId).map((r) => r.agentId));
      for (const a of agentsWithQueuedWords(p.words)) wordsAgents.add(a);
      for (const agentId of wordsAgents) {
        if (now() >= wordsDeadline) break;
        try { await relayWordsFor(agentId, { deadlineAt: wordsDeadline }); } catch { /* queued for the next poll */ }
      }
      let res;
      // LIN-3667: `credential` is the 401 only; any other throw (a failed connect, LIN-3495) is transient `network`.
      try { res = await c.poll(); } catch (e) {
        if (e.code === CREDENTIAL_REJECTED) return { reason: 'credential', message: e.message };
        return { reason: 'network', message: e.message };
      }
      if (res.status !== 200) return { reason: 'error', status: res.status };
      const { items = [], halt = null, otherConsumerLastSeenAt = null } = res.json || {};
      if ((halt ? halt.mode : null) !== (state.lastHalt ?? null)) return { reason: 'halt', halt };
      const ledger = loadLedger();
      const work = [];
      for (const it of items) {
        let wakeRoot = null;
        if (it.kind === 'wake' && it.dispatchedBy == null && it.followUpTo) {
          // LIN-3685: the root read follows a good poll and fails the same two ways, so it classifies the same way.
          try { wakeRoot = wakeRootFrom(await c.watch(it.followUpTo)); } catch (e) {
            if (e.code === CREDENTIAL_REJECTED) return { reason: 'credential', message: e.message };
            return { reason: 'network', message: e.message };
          }
        }
        const d = preConfirmDecision(it, { ownerAccountId: state.ownerAccountId, halt, ledger, otherConsumerLastSeenAt, now: now(), tokenExpiresAt: state.expiresAt, wakeRoot });
        if (d.decision === 'abort') return { reason: 'abort', message: 'another consumer polled this workspace recently' };
        if (d.decision === 'take') work.push(it.id);
      }
      if (work.length) {
        const seen = readJson(p.waitSeen, {});
        const d = debounceWork(work, seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {}, now(), WAIT_DEBOUNCE_MS);
        if (d.report.length) {
          writeJson(p.waitSeen, d.next);
          return { reason: 'work', items: d.report };
        }
      }
      const transcriptMtimeFor = (row) => {
        const file = row.agentId ? findTranscript(transcriptRoot, row.agentId) : null;
        return file ? mtimeOf(file) : null;
      };
      // LIN-3669: read Harbour (and the transcript tail) only for rows already past a threshold.
      const evidence = new Map();
      for (const row of stallCandidates(ledger, now(), { transcriptMtimeFor })) {
        const cached = evidenceCache.get(row.itemId);
        if (cached && now() - cached.at < evidenceTtlMs) { evidence.set(row.itemId, cached.evidence); continue; }
        let dispatch;
        try { dispatch = dispatchEvidence(await c.watch(row.itemId)); } catch { dispatch = 'unreadable'; }
        const file = row.agentId ? findTranscript(transcriptRoot, row.agentId) : null;
        let finished = false;
        try { finished = file ? transcriptFinished(readTailLines(file, TRANSCRIPT_TAIL_BYTES)) : false; } catch { /* unreadable transcript: not finished */ }
        evidence.set(row.itemId, { dispatch, finished });
        evidenceCache.set(row.itemId, { at: now(), evidence: { dispatch, finished } });
      }
      const sweep = watchdogSweep(ledger, now(), {
        currentTokenId: currentTokenId(),
        transcriptMtimeFor,
        evidenceFor: (row) => evidence.get(row.itemId) ?? null
      });
      if (sweep.actions.length) saveLedger(sweep.ledger);
      const stalls = [];
      for (const a of sweep.actions) {
        if (a.action === 'clear' || a.action === 'defer') continue;
        if (a.post) await post(a.itemId, { message: a.message, kind: 'status', stepId: a.stepId });
        if (a.action === 'fail' || a.action === 'settle') await stopItemBroker(a.itemId);
        if (a.action === 'settle') continue; // settled by Harbour: not a stall to report
        stalls.push({ itemId: a.itemId, agentId: a.agentId, action: a.action, stop: a.stop, finished: a.finished, posted: a.post });
      }
      if (stalls.length) return { reason: 'stall', stalls };
    }
    await sleep(Math.max(5, Math.min(pollMs, heartbeatMs) / 2));
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) return resolve('');
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  runCommand(process.argv.slice(2))
    .then((out) => { process.stdout.write(`${JSON.stringify(out, null, 2)}\n`); })
    .catch((err) => { process.stderr.write(`runner: ${err.message}\n`); process.exit(1); });
}
