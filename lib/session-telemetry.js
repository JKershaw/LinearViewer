// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/session-telemetry.js
 *
 * Read-only telemetry extraction for autopilot sessions and worker runs (LIN-594).
 *
 * The dispatch runner emits free-form feedback entries — heartbeats, evidence
 * pointers, terminal markers — that all land in a loop's `feedback[]` as
 * `{ message, url, urlLabel, timestamp }` (`lib/dispatch-store.js`, carried
 * through `lib/pipeline-loops.js`). This module derives the observation page's
 * `{ runtime, metrics[], producedArtifacts[], model?, usage? }` from that
 * substrate WITHOUT mutating it — the same tolerant, read-only discipline as
 * `lib/dispatch-terminal.js` (anchored regex, last/all matches, never throws on
 * malformed input).
 *
 * Field sourcing (all read-only; nothing is invented):
 *  - runtime           → session/run `dispatchedAt` → `completedAt`. The
 *                        `[done] Task completed in Xm Ys` marker is parsed only
 *                        as a `crossCheck`, never as the source of truth.
 *  - metrics[]         → heartbeat markers, both the compact
 *                        (`[working] 6 tools/32s · alive`) and rich
 *                        (`12 tools in 8m 11s: Bash×7, Read×2 · 15 total`) forms.
 *  - producedArtifacts → `[evidence]` markers; URLs are read from BOTH the
 *                        message text and the structured `url`/`urlLabel` fields.
 *  - model?            → OPTIONAL and OMITTED today. The worker model is not
 *                        currently emitted anywhere in dispatch/feedback/session
 *                        data (`[started]`/`[working]` carry session id + tty
 *                        only; `lib/llm-call-log.js` tracks the *server's*
 *                        recommend/recap calls, not the worker's session). We do
 *                        NOT infer it from unrelated markers. The recommended
 *                        runner-side change is a small paired emission — append
 *                        `· model <id>` to the `[started]` marker (or post it via
 *                        `POST /api/proxy/agent/status`). `parseModel` reads that
 *                        tolerantly when it arrives and the field stays omitted
 *                        until then.
 *  - usage?            → OPTIONAL, on a RUN only (not a session), attached when the runner
 *                        has posted a `kind: 'usage'` feedback entry (LIN-1425); `parseUsage`
 *                        reads the LAST one (LIN-4134, lib/row-usage.js). Carries
 *                        the five raw Anthropic token fields, `model`, and a
 *                        nullable `costUsd` — native where the harness reports
 *                        one (`opencode`), otherwise DERIVED from the token
 *                        counts and the catalog rates `lib/model-pricing.js`
 *                        reads (LIN-1495, LIN-4358), since `claude-code` has no native cost
 *                        field. Still null when the model is unpriceable.
 */

import { findTerminalFeedback, deriveCompletedAt } from './dispatch-terminal.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { lastUsageEntry } from './row-usage.js';
import { USAGE_TOKEN_FIELDS, USAGE_LANES } from './request-usage-vocabulary.js';
import { recordUnpricedModel } from './unpriced-models.js';
import { ISSUE_ID_REGEX } from './workspace.js';
import { toEpochMs } from './utils/time.js';
import { DECISION_LIFECYCLE_STAMP_KINDS, PARKED_WAIT_SKIPPED_KINDS, entrySpeaksForRun } from './dispatch-feedback-kinds.js';

// LIN-3037 (Surface 11): the decision-lifecycle stamp kinds, shared by both
// `parseHeartbeats` and `parseParkedWait` below. Derived from the kinds table
// (lib/dispatch-feedback-kinds.js, LIN-4455), a leaf, so importing it closes no
// cycle with `digest-feedback.js`.
const _isStampEntry = (entry) => DECISION_LIFECYCLE_STAMP_KINDS.has(entry?.kind);

// LIN-4240: "not a statement about session state" for `parseParkedWait` only: the
// kinds it walks PAST when it looks for the newest state-bearing entry.
// Skipped: `PARKED_WAIT_SKIPPED_KINDS` (the kinds table's `relay` role: the runner's
// tool activity, usage and resources entries, relays and not statements about the
// session's state); a legacy UNTAGGED `[usage]` line (no `kind`, from
// before entries were tagged); decision-lifecycle stamps (`_isStampEntry`, the
// shared set above); and `[ticket]` markers that `TICKET_PREFIX` matches. The
// reaper posts those with `kind:'status'`, so the message is what identifies
// them. TICKET_PREFIX is declared further down the module; this predicate only
// runs at call time, after the module has loaded.
// Everything else is state-bearing and decisive, including assistant-text,
// untagged lines, heartbeats, `[done]`/`[failed]`/`[blocked]`, `refusal`,
// `decision`, and a `[ticket]`-looking line TICKET_PREFIX does not match. A
// trailing kind that is neither skipped nor state-bearing still hides a park;
// that is the accepted limit.
// Deliberately NOT shared with `findWakeEvent` (lib/dispatch-terminal.js): that
// returns the last MATCHING marker, a different question from "what is the
// newest non-skipped entry" (its rule is the table's `mayCarryWake` role).
// LIN-4560: exported as `isNonStateEntry` for the transcript's entries (lib/dispatch-transcript.js), which draw no
// bubble for a run's own entry this calls not a statement (a relay, a stamp, a legacy `[usage]` line, a `[ticket]`
// marker), so the transcript and the parked-wait walk agree on what the run said.
const _isNonStateEntry = (entry) => {
  if (_isStampEntry(entry)) return true;
  if (PARKED_WAIT_SKIPPED_KINDS.has(entry?.kind)) return true;
  // LIN-4559: a child agent's words are no statement about the run's state, so a child text that is the newest
  // entry does not hide the wait the run itself is parked on (the table's `speaksForRun` role).
  if (!entrySpeaksForRun(entry)) return true;
  const message = entry?.message || '';
  if (!entry?.kind && /^\s*\[usage\]/i.test(message)) return true;
  return TICKET_PREFIX.test(message);
};

// ─── Tolerant primitives ─────────────────────────────────────────────────────

/**
 * Parse a human duration like `45s`, `8m 11s`, `2m`, `1h 5m 3s` into seconds.
 * Tolerant: returns null when no h/m/s token is present. Only h/m/s tokens are
 * read, so adjacent prose (e.g. `... 3 mentions`) cannot be mistaken for time.
 *
 * @param {string} str
 * @returns {number|null}
 */
function parseDurationToSeconds(str) {
  if (typeof str !== 'string') return null;
  let total = 0;
  let found = false;
  const h = /(\d+)\s*h(?:ours?|rs?)?\b/i.exec(str);
  const m = /(\d+)\s*m(?:in(?:ute)?s?)?\b/i.exec(str);
  const s = /(\d+)\s*s(?:ec(?:ond)?s?)?\b/i.exec(str);
  if (h) { total += parseInt(h[1], 10) * 3600; found = true; }
  if (m) { total += parseInt(m[1], 10) * 60; found = true; }
  if (s) { total += parseInt(s[1], 10); found = true; }
  return found ? total : null;
}

// ─── runtime ─────────────────────────────────────────────────────────────────

// The stated duration tail of a terminal marker, e.g. "... completed in 55s",
// "... landed in 3s". Cross-check only — never the source of truth for runtime.
const DONE_DURATION_RE = /\bin\s+(\d+\s*[hms](?:\s*\d+\s*[hms])*)/i;

function _parseDoneDuration(feedback) {
  const terminal = findTerminalFeedback(feedback);
  if (!terminal) return null;
  const match = DONE_DURATION_RE.exec(terminal.entry?.message || '');
  if (!match) return null;
  const seconds = parseDurationToSeconds(match[1]);
  if (seconds == null) return null;
  return { seconds, ms: seconds * 1000, raw: match[1].trim() };
}

/**
 * Runtime derived from the authoritative timestamps, with the terminal marker's
 * stated duration carried alongside as a verification-only cross-check.
 *
 * @param {string|Date|null} dispatchedAt
 * @param {string|Date|null} completedAt
 * @param {Array<Object>} [feedback]
 * @returns {{ms: number|null, dispatchedAt: string|null, completedAt: string|null, crossCheck: {seconds: number, ms: number, raw: string}|null}}
 */
export function deriveRuntime(dispatchedAt, completedAt, feedback = []) {
  const start = toEpochMs(dispatchedAt);
  const end = toEpochMs(completedAt);
  const ms = start != null && end != null ? end - start : null;
  return {
    ms: ms != null && ms >= 0 ? ms : null,
    dispatchedAt: dispatchedAt || null,
    completedAt: completedAt || null,
    crossCheck: _parseDoneDuration(feedback),
  };
}

// ─── metrics[] (heartbeats) ──────────────────────────────────────────────────

// A line is a candidate heartbeat if it is a [working] beat, reports no tool
// calls, or states "N tools in/<time>". This deliberately tolerates the rich
// form that arrives without a [working] prefix.
const HEARTBEAT_HINT = /\[working|no tool calls|\d+\s*tools?\s*(?:in\b|\/)/i;
const TOOL_COUNT_RE = /(\d+)\s*tools?\b/i;
const ELAPSED_RE = /(?:tools?|calls)\s*(?:in|\/)\s*([^·:]+)/i;
// Per-tool breakdown uses the multiplication sign (Bash×7). ASCII 'x' is
// intentionally NOT accepted — it would false-match names like "Linux2".
const BREAKDOWN_RE = /([A-Za-z][A-Za-z0-9_+#-]*)\s*×\s*(\d+)/g;
const TOTAL_RE = /(\d+)\s*total\b/i;

/**
 * Parse a single heartbeat message into a structured activity snapshot, or null
 * if the message is not a heartbeat / carries no tool count.
 *
 * @param {string} message
 * @param {string|null} [timestamp]
 * @returns {{toolCount: number, elapsedSeconds: number|null, breakdown: Object|null, total: number|null, state: ('running'|'idle'|null), timestamp: string|null, raw: string}|null}
 */
export function parseHeartbeat(message, timestamp = null) {
  if (typeof message !== 'string' || !HEARTBEAT_HINT.test(message)) return null;

  const noTools = /no tool calls/i.test(message);
  const countMatch = TOOL_COUNT_RE.exec(message);
  const toolCount = noTools ? 0 : countMatch ? parseInt(countMatch[1], 10) : null;
  if (toolCount == null) return null;

  const elapsedMatch = ELAPSED_RE.exec(message);
  const elapsedSeconds = elapsedMatch ? parseDurationToSeconds(elapsedMatch[1]) : null;

  const breakdown = {};
  BREAKDOWN_RE.lastIndex = 0;
  let b;
  while ((b = BREAKDOWN_RE.exec(message))) breakdown[b[1]] = parseInt(b[2], 10);

  const totalMatch = TOTAL_RE.exec(message);
  const total = totalMatch ? parseInt(totalMatch[1], 10) : null;

  let state = null;
  if (/running/i.test(message)) state = 'running';
  else if (noTools) state = 'idle';

  return {
    toolCount,
    elapsedSeconds,
    breakdown: Object.keys(breakdown).length ? breakdown : null,
    total,
    state,
    timestamp: timestamp || null,
    raw: message,
  };
}

/**
 * Parse every heartbeat in a feedback list, in order. Non-heartbeat and
 * malformed entries are skipped without throwing.
 *
 * @param {Array<{message?: string, timestamp?: string}>} feedback
 * @returns {Array<Object>}
 */
export function parseHeartbeats(feedback) {
  if (!Array.isArray(feedback)) return [];
  const out = [];
  for (const entry of feedback) {
    // A decision entry (LIN-2181) carries free-form human prose (question/options[].label)
    // that can incidentally match HEARTBEAT_HINT (e.g. "batch 3 tools in one turn?"), minting
    // a phantom metric. Excluded by kind, not by content — a positive `kind === 'heartbeat'`
    // allow-list would silently zero `kind:'status'` beats and untagged pre-LIN-1475 rows,
    // which carry no `kind` at all.
    if (entry?.kind === 'decision') continue;
    // LIN-3037: a decision-lifecycle stamp's message (e.g. a withdrawal's
    // free-text `reason`) can incidentally match HEARTBEAT_HINT the same way
    // decision prose can (LIN-2182 above) — excluded by kind for the same
    // reason.
    if (_isStampEntry(entry)) continue;
    const metric = parseHeartbeat(entry?.message || '', entry?.timestamp || null);
    if (metric) out.push(metric);
  }
  return out;
}

// ─── producedArtifacts[] (evidence) ──────────────────────────────────────────

const EVIDENCE_PREFIX = /^\s*\[evidence\]/i;
const EVIDENCE_LABEL_RE = /\[evidence\]\s*([^·\n]*?)\s*(?:·|https?:|$)/i;
const MENTIONS_RE = /·\s*(\d+)\s*mentions?\b/i;
const URL_RE = /https?:\/\/[^\s)·,]+/g;

/**
 * Collect artifact URLs from `[evidence]` feedback entries, reading URLs from
 * BOTH the message text and the structured `url`/`urlLabel` fields. Deduped by
 * URL (first occurrence wins).
 *
 * @param {Array<{message?: string, url?: string, urlLabel?: string, timestamp?: string}>} feedback
 * @returns {Array<{url: string, label: string|null, mentions: number|null, timestamp: string|null}>}
 */
export function parseEvidenceArtifacts(feedback) {
  if (!Array.isArray(feedback)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of feedback) {
    const message = entry?.message || '';
    if (!EVIDENCE_PREFIX.test(message)) continue;

    const labelMatch = EVIDENCE_LABEL_RE.exec(message);
    const textLabel = labelMatch ? labelMatch[1].trim() : '';
    const mentionsMatch = MENTIONS_RE.exec(message);
    const mentions = mentionsMatch ? parseInt(mentionsMatch[1], 10) : null;

    const urls = [];
    if (entry?.url) urls.push(String(entry.url).trim());
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(message))) urls.push(m[0].replace(/[.,;)]+$/, ''));

    for (const url of urls) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        label: entry?.urlLabel || textLabel || null,
        mentions,
        timestamp: entry?.timestamp || null,
      });
    }
  }
  return out;
}

// ─── ticketWalk? (worker-lane [ticket] markers, LIN-2242/LIN-2243) ────────────

// The identifier group is the task's identifier as Harbour renders it, any provider (LIN-2805): GitHub
// `#<n>` (lib/providers/github), a Jira or Linear key `<KEY>-<n>` (`ABC-12`, `LIN-123`, `M5-100`), local
// `LOCAL-<n>` (lib/local-store.js). Deliberately tighter than `ISSUE_ID_REGEX` (lib/workspace.js), which
// validates API input: a key needs digits after its dash, so the docs' `LIN-XXXX` placeholder, a bare word,
// a bare number or a UUID never becomes a walk entry. The runner's relay (simple-dispatcher transcript.js
// `TICKET_MARKER_LINE`) carries the same source text; change the two together (LIN-2504).
const TICKET_PREFIX = /^\s*\[ticket\]\s*(#\d+|[A-Z][A-Z0-9]*-\d+)\s+(started|done|blocked|refused|dissolved|trimmed)\b\s*(?:[—-]\s*(.*))?$/i;

/**
 * Parse `[ticket] <identifier> <state>[ — <outcome>]` markers (LIN-2242's worker-
 * lane convention; `<identifier>` is `LIN-123`, `#55`, `ABC-12`, LIN-2805) into an ordered per-lane ticket walk. One entry per
 * identifier — a later marker for the same ticket (e.g. `started` then
 * `done`) overwrites the earlier one in place, so the walk reflects each
 * ticket's LATEST known state while preserving first-seen order. Tolerant:
 * malformed/missing feedback yields [], never throws.
 *
 * @param {Array<{message?: string, timestamp?: string}>} feedback
 * @returns {Array<{identifier: string, state: string, outcomeLine: string|null, timestamp: string|null}>}
 */
export function parseTicketMarkers(feedback) {
  if (!Array.isArray(feedback)) return [];
  const byId = new Map();
  for (const entry of feedback) {
    const match = TICKET_PREFIX.exec(entry?.message || '');
    if (!match) continue;
    const [, identifier, rawState, outcomeLine] = match;
    byId.set(identifier, {
      identifier,
      state: rawState.toLowerCase(),
      outcomeLine: outcomeLine ? outcomeLine.trim() : null,
      timestamp: entry?.timestamp || null,
    });
  }
  return Array.from(byId.values());
}

// ─── parkedWait? (LIN-2244: parked on an async wait, distinct from "working") ─

// LIN-4558: the waiting check reads the runner's own wait lines, each by its exact shape, never a broad
// "pending"/"waiting" guess (a wider hint would false-positive on unrelated "pending review"-type prose).
// Before LIN-4558 it was one hint, `/scheduled wakeup/i` (LIN-2244, anchored to 2026-08-23's W1/W3 lanes:
// `[working · verifying] Not done yet — a scheduled wakeup still pending.`), so a run waiting on a
// sub-agent, a background task or a child run never read as parked. The shapes, all from
// simple-dispatcher (hook.js decideHookAction, heartbeat.js buildHeartbeatMessage / buildWaitingMessage):
//   1. `[waiting] waiting on <what> · <age> · next heartbeat in ≤5m`: the waiting heartbeat of a run
//      parked on another session (PENDING-EXTERNAL; LIN-4558). `<what>` may carry `(run <itemId>)`
//      for each dispatched child run.
//   2. `[pending] Not done — <what>. Awaiting completion...`: the PENDING-EXTERNAL park itself (the
//      Stop status that starts the wait); a bare `[pending] …` an agent posts is a wait too.
//   3. `[working · verifying] verifying in background (<what>) · idle …`: the heartbeat of a run
//      deferred on its own background task, sub-agent or monitor (EXECUTING + awaitingVerify).
//   4. `[working · verifying] Not done yet — <what> still pending. …`: the Stop status of that defer.
//   5. `[working · verifying] Not done — <what>. Awaiting self-completion...`: PENDING-INTERNAL.
//   6. any line naming a scheduled wakeup (the LIN-2244 hint, kept).
// Not waits, and not matched: "Completion unconfirmed" (no sentinel: awaiting the agent's own answer,
// not something it waits on) and the coordinator's "Confirming completion" cross-check.
const PARKED_WAIT_SHAPES = [
  /^\s*\[waiting\]\s*waiting on\s+(.+?)(?:\s+·\s|$)/i,
  /^\s*\[pending\](?:\s*Not done\s*[—–-]\s*(.+?)\.\s*Awaiting completion)?/i,
  /^\s*\[working\s*·\s*verifying\]\s*verifying in background(?:\s*\((?!completion unconfirmed)(.+?)\))?(?:\s+·\s|$)/i,
  /^\s*\[working\s*·\s*verifying\]\s*Not done yet\s*[—–-]\s*(.+?)\s+still pending/i,
  /^\s*\[working\s*·\s*verifying\]\s*Not done\s*[—–-]\s*(.+?)\.\s*Awaiting self-completion/i,
];
const PARKED_WAIT_HINT = /scheduled wakeup/i;
// A dispatched child run named in a waiting line: `(run <itemId>)`.
const PARKED_WAIT_RUN_RE = /\s*\(run ([A-Za-z0-9_-]{1,64})\)/g;
const PARKED_WAIT_WHAT_MAX = 240;

/**
 * LIN-4558: read one feedback message as a wait line. Returns null when it is not one, else
 * `{ what, runIds }`: `what` is what the run waits on, in its own words with any `(run <id>)` taken
 * out (null when the line does not say), and `runIds` the dispatched child runs it names.
 *
 * @param {string} message
 * @returns {{what: string|null, runIds: string[]}|null}
 */
export function parseParkedWaitLine(message) {
  if (typeof message !== 'string' || !message) return null;
  let raw;
  const shape = PARKED_WAIT_SHAPES.map((re) => re.exec(message)).find(Boolean);
  if (shape) raw = shape[1] || null;
  else if (PARKED_WAIT_HINT.test(message)) raw = 'a scheduled wakeup';
  else return null;
  if (!raw) return { what: null, runIds: [] };
  const runIds = [...raw.matchAll(PARKED_WAIT_RUN_RE)].map((m) => m[1]);
  const words = raw.replace(PARKED_WAIT_RUN_RE, '').replace(/\s+/g, ' ').trim().slice(0, PARKED_WAIT_WHAT_MAX);
  // The runner's background-wait beat names a wakeup by its task name, "(scheduled wakeup)"; read it as the
  // Stop status does, "a scheduled wakeup", so one wait reads one way.
  const what = /^scheduled wakeup$/i.test(words) ? 'a scheduled wakeup' : (words || null);
  return { what, runIds };
}

/**
 * Whether a session/run is CURRENTLY parked on a pending async wait (e.g. a
 * ScheduleWakeup-driven CI poll) — distinct from both "working" (real
 * activity) and "blocked on a human" (the `[blocked]` marker,
 * `lib/run-view.js`'s `runIsWaiting`). Tolerant, feedback[]-only,
 * heuristic by design (v1: no new wire field) — mirrors the discipline of
 * `parseTicketMarkers`/`parseEvidenceArtifacts` above.
 *
 * "Currently" is decided by the NEWEST STATE-BEARING entry, not the literal
 * newest one (LIN-4240). The walk passes over entries that are not statements
 * about session state (`_isNonStateEntry`: kinds `tool`, `usage` and
 * `resources`, a legacy untagged `[usage]` line, decision-lifecycle stamps, and
 * `[ticket]` markers matched by TICKET_PREFIX), so a relay posted after a park
 * by any process does not hide it. Anything else decides: assistant text, a
 * heartbeat, `[done]`, `[blocked]`, a refusal, an untagged line. A trailing
 * kind that is neither skipped nor state-bearing still hides a park (accepted
 * limit).
 *
 * A session that was parked earlier but has since posted a state-bearing entry
 * that is not a park (real progress, a terminal marker, a blocked marker) is
 * not reported as parked now. `since` is the start of the CONTIGUOUS run of
 * parked-wait entries ending at the newest state-bearing one, walked over the
 * same skipped entries, so a lane that parks, resumes, and parks again reports
 * only the CURRENT park's duration. `latest` is that newest state-bearing
 * entry's timestamp, so a heartbeat that still mentions the wait advances it.
 * A wait line is any shape `parseParkedWaitLine` reads (LIN-4558). `what` (what
 * the run waits on) and `runIds` (the dispatched child runs it names) are
 * sparse: present only when a line of the current wait says.
 *
 * @param {Array<{message?: string, timestamp?: string}>} feedback
 * @returns {{since: string|null, latest: string|null, what?: string, runIds?: string[]}|null}
 */
export function parseParkedWait(feedback) {
  if (!Array.isArray(feedback) || !feedback.length) return null;
  let lastIdx = feedback.length - 1;
  while (lastIdx >= 0 && _isNonStateEntry(feedback[lastIdx])) lastIdx--;
  if (lastIdx < 0) return null;
  const last = feedback[lastIdx];
  const newest = parseParkedWaitLine(last?.message || '');
  if (!newest) return null;
  let sinceIdx = lastIdx;
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (_isNonStateEntry(feedback[i])) continue;
    if (!parseParkedWaitLine(feedback[i]?.message || '')) break;
    sinceIdx = i;
  }
  // LIN-4558: what it waits on, from the newest line that says (a waiting heartbeat names it; a bare
  // `[pending]` may not, so an earlier line of the same wait can). Sparse: a park whose lines never
  // say keeps the `{since, latest}` shape.
  let named = newest;
  for (let i = lastIdx; i >= sinceIdx && !named.what; i--) {
    if (_isNonStateEntry(feedback[i])) continue;
    const line = parseParkedWaitLine(feedback[i]?.message || '');
    if (line && line.what) named = line;
  }
  return {
    since: feedback[sinceIdx]?.timestamp || null,
    latest: last?.timestamp || null,
    ...(named.what ? { what: named.what } : {}),
    ...(named.runIds.length ? { runIds: named.runIds } : {}),
  };
}

// ─── model? (forward-compat, omitted until the runner emits it) ───────────────

const STARTED_PREFIX = /^\s*\[started\]/i;
const MODEL_RE = /\bmodel[:=\s]+([A-Za-z0-9._/-]+)/i;

/**
 * The worker model, IF the runner has started emitting it on the `[started]`
 * marker (e.g. `[started] session abc · tty 3 · model claude-opus-4-8`).
 * Returns null today — the field is omitted from telemetry until then. Never
 * inferred from unrelated markers.
 *
 * @param {Array<{message?: string}>} feedback
 * @returns {string|null}
 */
export function parseModel(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (const entry of feedback) {
    const message = entry?.message || '';
    if (!STARTED_PREFIX.test(message)) continue;
    const m = MODEL_RE.exec(message);
    if (m) return m[1];
  }
  return null;
}

// ─── usage? (LIN-1425, forward-compat, omitted until the runner emits it) ────
//
// The runner posts a `kind: 'usage'` feedback entry whose `message` carries a JSON
// payload (LIN-1475 exposes `kind` on formatted feedback entries, so this gates on
// the structured field rather than scraping prose). claude-code posts a CUMULATIVE
// snapshot on each Stop, so the LAST entry wins and is never summed (LIN-4134:
// lib/row-usage.js decides running total vs per-run delta).
//
// Only the five raw Anthropic token fields + model + a nullable costUsd are
// read; anything else in the payload is ignored so vendor-noise fields never
// leak into telemetry. Malformed, truncated, or absent payloads are tolerated
// — parseUsage never throws, and returns null instead of a partial object.
//
// `costUsd` now has TWO provenances (LIN-1495). A native one, which opencode
// reports and which always wins; and a derived one, computed here from the five
// token counts and the catalog rates lib/model-pricing.js reads for the harness
// that has no native cost at all (claude-code). The field name and its nullable
// convention are unchanged (LIN-1086): null still means "unknown", and an
// unpriceable model still yields null rather than a guessed or zero figure.
//
// Which entry counts, and whether it is a running total, is decided in
// lib/row-usage.js (LIN-4134). This module parses only the entry that answer selects.

const USAGE_NUMBER_FIELDS = USAGE_TOKEN_FIELDS;

/**
 * Parse a single `kind: 'usage'` feedback entry's JSON payload out of its
 * `message` (format: `[usage] { ...json... }`). Tolerant: returns null on any
 * non-string message, missing/invalid JSON, or a payload with no recognized
 * fields. Never throws.
 *
 * @param {string} message
 * @returns {{harness?: string, model?: string, effort?: string, inputTokens?: number, outputTokens?: number, cacheCreationInputTokens?: number, cacheCreation1hInputTokens?: number, cacheReadInputTokens?: number, lane: string|null, costUsd: number|null}|null}
 */
function parseUsagePayload(message) {
  if (typeof message !== 'string') return null;
  const start = message.indexOf('{');
  if (start === -1) return null;
  let payload;
  try {
    payload = JSON.parse(message.slice(start));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const usage = {};
  if (typeof payload.harness === 'string') usage.harness = payload.harness;
  if (typeof payload.model === 'string') usage.model = payload.model;
  // Effort (LIN-2615): open-string passthrough like harness/model above — NOT
  // lane's closed enum below. Squashing an unknown level to null would destroy
  // the datum the Phase 2 self-assessment read-out exists to collect; the
  // conditional form (vs. an unconditional assign) is what keeps this a
  // no-op when the field is absent, matching harness/model's own convention.
  if (typeof payload.effort === 'string') usage.effort = payload.effort;
  for (const field of USAGE_NUMBER_FIELDS) {
    if (Number.isFinite(payload[field])) usage[field] = payload[field];
  }
  if (Object.keys(usage).length === 0) return null;
  // lane is a closed enum (Strategy A) — always present, null when unknown,
  // matching costUsd's LIN-1086 nullable idiom. Unlike the open-vocabulary
  // harness/model fields above, an unrecognized/non-string/absent value is
  // deliberately squashed to null rather than passed through raw: downstream
  // consumers groupBy lane, and an unconstrained value would mint a phantom
  // partition. null means "we don't know which lane" and must never be
  // defaulted to 'subscription'.
  usage.lane = USAGE_LANES.includes(payload.lane) ? payload.lane : null;
  // costUsd is nullable by design (LIN-1086 shape) — always present, null when
  // the harness has no native cost (claude-code) or the payload omits it.
  //
  // A native cost is authoritative and always wins. Only when it is absent do we
  // DERIVE one (LIN-1495) from the five raw token counts and the catalog rates
  // lib/model-pricing.js reads (LIN-4358) — the case claude-code is permanently in, since it does
  // not route through OpenRouter and reports no cost anywhere in its transcript.
  // This is the one place both harnesses converge on a single vocabulary, so it is
  // the one place the derivation belongs; downstream the shapes have already
  // diverged into two whitelists and two render paths. A native cost (the harness
  // reports its own costUsd) IS priced at the time of spend and never restated.
  // A derived cost is NOT: computeUsageCostUsd re-runs over these same stored raw
  // token counts on every later read (e.g. /api/proxy/cost, the KPI projection), so
  // a catalog price change restates every derived-cost session's history
  // retroactively, silently, the next time it is read (LIN-2384; LIN-4358 moved the
  // rates from a hand table to the catalog, so this now happens without an edit).
  //
  // computeUsageCostUsd is pure, synchronous and total — it returns null rather
  // than throwing or guessing — so the tolerance contract above is preserved, the
  // nullable convention survives an unpriceable model (`<synthetic>`, a bare alias,
  // a model the catalog does not list), and computeUsageCostUsd's own derivation adds
  // no key beyond costUsd (scoped to that function — the usage object above it
  // does gain keys, e.g. effort, LIN-2615).
  usage.costUsd = typeof payload.costUsd === 'number'
    ? payload.costUsd
    : computeUsageCostUsd(usage);
  // LIN-3094: feeds the pricing sweep's every-tick "unpriced model in use" log.
  if (usage.costUsd === null && usage.model !== undefined) recordUnpricedModel(usage.model);
  return usage;
}

/**
 * One row's usage state, read from one `kind: 'usage'` entry (LIN-4136). `absent` when there is
 * no entry; `unreadable` when the entry does not parse; `present` otherwise, with the parsed usage.
 * The three states are kept apart on purpose: `parseUsage` collapses the first two into null,
 * and a figure that must tell "never posted" from "posted, but not readable" reads this instead.
 *
 * @param {{kind?: string, message?: string}|null|undefined} entry  a raw usage entry, or none
 * @returns {{state: 'absent'|'unreadable'|'present', usage: Object|null}}
 */
export function readUsageEntry(entry) {
  if (!entry) return { state: 'absent', usage: null };
  const usage = parseUsagePayload(entry.message);
  return usage ? { state: 'present', usage } : { state: 'unreadable', usage: null };
}

/**
 * The row's usage state (LIN-4136): its LAST `kind: 'usage'` entry, read by `readUsageEntry`.
 * Never an older entry instead.
 *
 * @param {Array<{kind?: string, message?: string}>} feedback
 * @returns {{state: 'absent'|'unreadable'|'present', usage: Object|null}}
 */
export function readRowUsage(feedback) {
  return readUsageEntry(lastUsageEntry(feedback));
}

/**
 * The row's usage: its LAST `kind: 'usage'` entry, parsed (LIN-4134, lib/row-usage.js),
 * or null when there is none or it is malformed (never an older entry instead). Use
 * `readRowUsage` where absent and unreadable must differ.
 *
 * @param {Array<{kind?: string, message?: string}>} feedback
 * @returns {Object|null}
 */
export function parseUsage(feedback) {
  return readRowUsage(feedback).usage;
}

// ─── resources? (LIN-1789, forward-compat, inert until a producer exists) ────
//
// A `kind: 'resources'` feedback entry whose `message` carries a JSON payload
// of host/session resource-usage figures (peak RSS, host memory/swap, OOM-kill
// delta, load average, clone disk usage). Same posture `usage` was in before
// its runner shipped: parsed and carried, but nothing produces it yet.
//
// Ten fields, all numeric-only — gated field-by-field via `Number.isFinite`,
// the same mechanism `parseUsagePayload` uses for its five token-count fields.
// The wire field names are a PROPOSAL (LIN-1790 has not adopted them), so an
// unrecognized key is silently dropped rather than treated as an error —
// exactly the tolerant-parse contract below asks for.
//
// Last-entry-wins over `feedback[]` filtered on `kind === 'resources'` —
// mirrors `parseUsage`'s walk.

const RESOURCES_NUMBER_FIELDS = [
  'peakRssBytes',
  'hostMemAvailableBytes',
  'hostMemTotalBytes',
  'hostSwapUsedBytes',
  'oomKillDelta',
  'loadAvg1',
  'cpuCount',
  'activeSessionCount',
  'cloneDiskBytes',
  'cloneCount',
];

/**
 * Parse a single `kind: 'resources'` feedback entry's JSON payload out of its
 * `message` (format: `[resources] { ...json... }`). Tolerant: returns null on
 * any non-string message, missing/invalid JSON, non-object/array payload, or a
 * payload with no recognized fields. Never throws.
 *
 * @param {string} message
 * @returns {{peakRssBytes?: number, hostMemAvailableBytes?: number, hostMemTotalBytes?: number, hostSwapUsedBytes?: number, oomKillDelta?: number, loadAvg1?: number, cpuCount?: number, activeSessionCount?: number, cloneDiskBytes?: number, cloneCount?: number}|null}
 */
function parseResourcesPayload(message) {
  if (typeof message !== 'string') return null;
  const start = message.indexOf('{');
  if (start === -1) return null;
  let payload;
  try {
    payload = JSON.parse(message.slice(start));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const resources = {};
  for (const field of RESOURCES_NUMBER_FIELDS) {
    if (Number.isFinite(payload[field])) resources[field] = payload[field];
  }
  if (Object.keys(resources).length === 0) return null;
  return resources;
}

/**
 * The session's most recent resource-usage snapshot, IF the runner has posted
 * a `kind: 'resources'` feedback entry. Feedback is walked in order and the
 * LAST parseable entry wins. Returns null (field omitted) when no entry is
 * present or every candidate is malformed.
 *
 * @param {Array<{kind?: string, message?: string}>} feedback
 * @returns {Object|null}
 */
export function parseResources(feedback) {
  if (!Array.isArray(feedback)) return null;
  let latest = null;
  for (const entry of feedback) {
    if (entry?.kind !== 'resources') continue;
    const parsed = parseResourcesPayload(entry.message);
    if (parsed) latest = parsed;
  }
  return latest;
}

// ─── decisions[] (LIN-2181, H2 of LIN-1725; inert until H3 wires a derivation) ─
//
// A `kind: 'decision'` feedback entry whose `message` carries a JSON payload
// describing an escalation-style decision surfaced by the runner (options,
// an optional recommendation, whether free text is accepted, and what to do
// `if_unanswered`). Same tolerant parse-from-first-`{` contract as
// `parseUsagePayload`/`parseResourcesPayload`: `JSON.parse` inside try/catch,
// non-object/array guard, field-by-field allow-listing, unknown keys
// dropped, never throws.
//
// This parser is deliberately STRICTER than the tolerance contract above
// requires, per LIN-2181's scoping:
//  - `decision_id` is mandatory. An id-less decision cannot be looked up or
//    re-answered, so a missing one drops the WHOLE entry (unlike every other
//    field here, which drops individually).
//  - `recommended` is cross-validated against `options[].id`. A value naming
//    an option that isn't (or is no longer) offered drops only the FIELD,
//    never the entry.
//  - `if_unanswered` stays an OPAQUE carrier: guarded to a plain object and
//    passed through as-is, with no enum validation of its contents. The
//    concrete `(a)/(b)/(c)` disposition vocabulary belongs to LIN-1727 and is
//    explicitly not this parser's to define.
//  - `on_answer` (LIN-2773 Area 1) is the opposite of `if_unanswered`: a
//    VALIDATING, not opaque, object guard. `effect` is checked against the
//    closed `{resume, dispatch, record}` set and `record_on` against the
//    shared `ISSUE_ID_REGEX` (`lib/workspace.js`) — each sub-field drops
//    individually on failure, same as `recommended`, and this parser never
//    throws or nulls the entry because of it. Additive: absent `on_answer`
//    produces a decision byte-identical to before this field existed.
//
// `options` is length-bounded — this parser carries a decision for display,
// it does not enforce exhaustive coverage of every option the runner sent.
//
// `parseDecisions` walks `feedback[]` filtered on `kind === 'decision'` and
// dedupes by `decision_id`, LAST-wins — mirrors the `kind === 'resources'`
// last-entry-wins walk above, since a re-post of the same id is a re-answer
// superseding the prior one, not a second record.

const DECISION_OPTIONS_MAX = 10;

function _parseDecisionOptions(value) {
  if (!Array.isArray(value)) return undefined;
  const options = [];
  for (const opt of value.slice(0, DECISION_OPTIONS_MAX)) {
    if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
    if (typeof opt.id !== 'string' || typeof opt.label !== 'string') continue;
    const clean = { id: opt.id, label: opt.label };
    if (Number.isFinite(opt.cost)) clean.cost = opt.cost;
    options.push(clean);
  }
  return options.length ? options : undefined;
}

function _parseIfUnanswered(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return { ...value };
}

const ON_ANSWER_EFFECTS = new Set(['resume', 'dispatch', 'record']);

// Validating guard for `decision.on_answer` (LIN-2773 Area 1). Unlike
// `_parseIfUnanswered`'s opaque object guard above, each field here is
// independently validated and FIELD-level dropped on invalid — `effect`
// against the closed vocabulary a rulings row may derive to, `record_on`
// against the same `ISSUE_ID_REGEX` every other issue-id-shaped field in
// this codebase validates against (imported from lib/workspace.js, never
// re-derived). Mirrors `recommended`'s cross-validation below: an invalid
// value drops only itself, never the whole `decision` entry, and this
// helper must never throw. Collapses to `undefined` (field omitted from
// `decision`) when the shape guard fails or no sub-field survives — the
// same "empty collapses to undefined" convention `_parseDecisionOptions`
// uses above, so a decision with no salvageable on_answer content is
// byte-identical to one that never carried the field at all.
function _parseOnAnswer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const clean = {};
  if (typeof value.effect === 'string' && ON_ANSWER_EFFECTS.has(value.effect)) {
    clean.effect = value.effect;
  }
  if (typeof value.record_on === 'string' && ISSUE_ID_REGEX.test(value.record_on)) {
    clean.record_on = value.record_on;
  }
  return Object.keys(clean).length ? clean : undefined;
}

/**
 * Parse a single `kind: 'decision'` feedback entry's JSON payload out of its
 * `message` (format: `[decision] { ...json... }`). Tolerant: returns null on
 * any non-string message, missing/invalid JSON, non-object/array payload, or
 * a payload with no string `decision_id`. Never throws.
 *
 * @param {string} message
 * @returns {{decision_id: string, question?: string, options?: Array<{id: string, label: string, cost?: number}>, recommended?: string, free_text?: boolean, if_unanswered?: Object, on_answer?: {effect?: 'resume'|'dispatch'|'record', record_on?: string}}|null}
 */
export function parseDecision(message) {
  if (typeof message !== 'string') return null;
  const start = message.indexOf('{');
  if (start === -1) return null;
  let payload;
  try {
    payload = JSON.parse(message.slice(start));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.decision_id !== 'string') return null;

  const decision = { decision_id: payload.decision_id };
  if (typeof payload.question === 'string') decision.question = payload.question;

  const options = _parseDecisionOptions(payload.options);
  if (options) decision.options = options;

  // Cross-validated against options[].id (not schema-relaxed): an invalid
  // value drops only this field, never the entry.
  if (typeof payload.recommended === 'string' && options?.some((o) => o.id === payload.recommended)) {
    decision.recommended = payload.recommended;
  }

  if (typeof payload.free_text === 'boolean') decision.free_text = payload.free_text;

  const ifUnanswered = _parseIfUnanswered(payload.if_unanswered);
  if (ifUnanswered) decision.if_unanswered = ifUnanswered;

  const onAnswer = _parseOnAnswer(payload.on_answer);
  if (onAnswer) decision.on_answer = onAnswer;

  return decision;
}

/**
 * Every `kind: 'decision'` feedback entry, deduped by `decision_id` with
 * LAST-wins semantics (a re-post of the same id supersedes the prior one).
 * Malformed/unsuitable entries are skipped without throwing.
 *
 * @param {Array<{kind?: string, message?: string}>} feedback
 * @returns {Array<Object>}
 */
export function parseDecisions(feedback) {
  if (!Array.isArray(feedback)) return [];
  const byId = new Map();
  for (const entry of feedback) {
    if (entry?.kind !== 'decision') continue;
    const decision = parseDecision(entry?.message);
    if (decision) byId.set(decision.decision_id, decision);
  }
  return Array.from(byId.values());
}

// ─── Composite builders ──────────────────────────────────────────────────────

// `withUsage` is set for a single run only (LIN-4136). A session has no usage of its own:
// a session spans several lineages, each with its own, so the one `usage` it could hold
// (the last entry of whichever row came last) was neither a session total nor a lineage total.
function _assembleTelemetry(runtime, allFeedback, { withUsage = false } = {}) {
  // LIN-4559: telemetry is what the run says about itself (its heartbeats, evidence, model, usage, resources, ticket
  // walk and wait), so it reads the run's own entries only: a child agent's words never become the run's heartbeat,
  // artifact or ticket marker. The transcript that shows them is drawn from the feedback, not from here.
  const feedback = allFeedback.filter(entrySpeaksForRun);
  const telemetry = {
    runtime,
    metrics: parseHeartbeats(feedback),
    producedArtifacts: parseEvidenceArtifacts(feedback),
  };
  const model = parseModel(feedback);
  if (model) telemetry.model = model; // optional: omitted when absent
  if (withUsage) {
    const usage = parseUsage(feedback);
    if (usage) telemetry.usage = usage; // optional: omitted when absent
  }
  const resources = parseResources(feedback);
  if (resources) telemetry.resources = resources; // optional: omitted when absent
  const ticketWalk = parseTicketMarkers(feedback);
  if (ticketWalk.length) telemetry.ticketWalk = ticketWalk; // optional: omitted for a non-lane run/session
  const parkedWait = parseParkedWait(feedback);
  if (parkedWait) telemetry.parkedWait = parkedWait; // optional: omitted when not currently parked
  return telemetry;
}

/**
 * Telemetry for a single worker run (loop). Runtime spans the run's
 * `dispatchedAt` → its terminal-marker completion time (null while open).
 *
 * @param {{dispatchedAt?: string, feedback?: Array<Object>}} run
 * @returns {{runtime: Object, metrics: Array, producedArtifacts: Array, model?: string, usage?: Object}}
 */
export function buildRunTelemetry(run = {}) {
  const feedback = Array.isArray(run.feedback) ? run.feedback : [];
  const completedAt = deriveCompletedAt(feedback);
  return _assembleTelemetry(deriveRuntime(run.dispatchedAt || null, completedAt, feedback), feedback, { withUsage: true });
}

/**
 * Telemetry for an assembled autopilot session. Runtime uses the session's
 * already-computed `dispatchedAt`/`completedAt` (LIN-591); metrics, artifacts
 * and model are aggregated across all of the session's loops' feedback. No
 * `usage`: a session spans lineages, and each lineage's cost is folded from its
 * own rows (LIN-4136, lib/row-usage.js), so the session carries none of its own.
 *
 * LIN-4201 (reader census, review note 1): NOT a reader of snapshot usage, so it is left in place. It never parses a
 * `[usage]` entry (`withUsage` is false), and its one caller, lib/pipeline-loops.js `_assembleRun`, uses it for
 * runtime, metrics, artifacts and model. No cost figure reads it (tests/unit/cost-read-census.test.js).
 *
 * @param {{dispatchedAt?: string, completedAt?: string, loops?: Array<{feedback?: Array<Object>}>}} session
 * @returns {{runtime: Object, metrics: Array, producedArtifacts: Array, model?: string}}
 */
export function buildSessionTelemetry(session = {}) {
  const loops = Array.isArray(session.loops) ? session.loops : [];
  const feedback = loops.flatMap((l) => (Array.isArray(l?.feedback) ? l.feedback : []));
  return _assembleTelemetry(
    deriveRuntime(session.dispatchedAt || null, session.completedAt || null, feedback),
    feedback
  );
}

/** LIN-4560: the parked-wait walk's own predicate, for the transcript's entries (see `_isNonStateEntry`). */
export const isNonStateEntry = _isNonStateEntry;

export const __internal = {
  parseDurationToSeconds,
  _parseDoneDuration,
  HEARTBEAT_HINT,
  PARKED_WAIT_SHAPES,
  BREAKDOWN_RE,
  EVIDENCE_PREFIX,
  MODEL_RE,
  // LIN-2253: exposed so kpi-stats.js's Mongo/Mango aggregation projection
  // can $regexMatch feedback messages against the SAME pattern
  // parseTicketMarkers uses, mirroring how dispatch-terminal.js's
  // TERMINAL_FEEDBACK_REGEX is already shared with that projection —
  // one definition, never re-typed at the query layer.
  TICKET_PREFIX,
};
