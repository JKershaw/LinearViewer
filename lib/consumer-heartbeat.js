/**
 * Consumer heartbeat field set and parser (LIN-1952).
 *
 * A dispatch consumer (simple-dispatcher, the runner kit, anything else) may
 * POST one of these every `intervalMs` so one GET /api/proxy/heartbeats says
 * which consumers are reporting, how loaded each host is and how many sessions
 * each runs. Harbour defines the fields here, once; consumers send only what
 * they actually measure. A field a consumer cannot supply is left out, never
 * faked (no guess, no placeholder 0).
 *
 * Privacy: the parser is an ALLOWLIST. Hostnames, usernames, paths and content
 * cannot get in: any key not named below is dropped, and each accepted value is
 * a bounded number, a pattern-checked token or a strict ISO UTC timestamp.
 *
 * `hostMemFreeBytes` is what `os.freemem()` reports. It is NOT "available"
 * memory and reads low on macOS, so it has a different name from LIN-1789's
 * `hostMemAvailableBytes` on purpose.
 *
 * This is the consumer-level channel. It is not the per-item `[working]`
 * marker line, and it does not replace last-poll tracking
 * (lib/consumer-poll-warning.js).
 */

/**
 * The field set, declared once. simple-dispatcher's builder test pins the same
 * list, so a rename on either side fails a test.
 */
export const HEARTBEAT_FIELDS = Object.freeze([
  'schema', 'consumerKind', 'instanceId', 'sentAt', 'intervalMs',
  'uptimeSec', 'platform', 'version', 'lastPollOkAt', 'pollIntervalMs',
  'loadAvg1', 'loadAvg5', 'loadAvg15', 'cpuCount',
  'hostMemFreeBytes', 'hostMemTotalBytes',
  'activeSessionCount', 'heldSessionCount',
  'authStoppedWorkspaces',
  // LIN-4632: appended last, in this order, so the pinned prefix is unchanged.
  'runnerContractVersion', 'oldStepKeySessionCount', 'oldStepKeyOutboxCount'
]);

export const HEARTBEAT_SCHEMA = 1;

// `stale` is true when ageMs > 3 x intervalMs (the contract clause in
// lib/runner-kit/contract.json).
export const HEARTBEAT_STALE_FACTOR = 3;

// intervalMs bounds: `stale` scales with it, so an absurd value would make a
// beat never stale.
export const MIN_INTERVAL_MS = 1000;
export const MAX_INTERVAL_MS = 3600000;

const CONSUMER_KIND_RE = /^[a-z0-9-]{1,32}$/;
const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PRINTABLE_RE = /^[\x20-\x7E]+$/;
// Strict ISO-8601 UTC (what `toISOString()` emits). Date.parse alone is not a
// guard: V8's legacy parser tolerates free text around a date, so a path or a
// name could ride in on a "timestamp". The pattern also bounds the length.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isIso(value) {
  return typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value));
}

const isNonNegFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
// LIN-4632: the new integer fields are capped at Number.MAX_SAFE_INTEGER. Above it a JSON number is no
// longer the integer that was sent (2**53 + 1 parses as 2**53), so it is not a real reading; the cap is
// the one the number type gives, not an invented limit. The existing fields keep isNonNegInt, uncapped,
// so their validation does not change.
const isSafeNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isSafePositiveInt = (v) => Number.isSafeInteger(v) && v > 0;
const shortString = (max) => (v) => typeof v === 'string' && v.length > 0 && v.length <= max && PRINTABLE_RE.test(v);

// Optional fields and their validators. A value failing its validator is
// dropped; the rest of the beat is kept.
const OPTIONAL = {
  uptimeSec: isNonNegFinite,
  platform: shortString(16),
  version: shortString(40),
  lastPollOkAt: isIso,
  pollIntervalMs: isNonNegFinite,
  loadAvg1: isNonNegFinite,
  loadAvg5: isNonNegFinite,
  loadAvg15: isNonNegFinite,
  cpuCount: isNonNegInt,
  hostMemFreeBytes: isNonNegFinite,
  hostMemTotalBytes: isNonNegFinite,
  activeSessionCount: isNonNegInt,
  heldSessionCount: isNonNegInt,
  // LIN-3618 (Harbour's half of LIN-3695): names of the workspaces a dispatcher
  // has paused because Harbour rejected their token. One bad element or more
  // than 16 drops the whole field. 16 x 64 chars fits the ingest byte cap.
  // Widening: a stopped workspace's name travels on other workspaces' beats, so
  // holders of those workspaces' tokens can read it; accepted because one
  // operator configures every workspace on a dispatcher host. If a host ever
  // serves workspaces of different owners, this needs per-workspace scoping.
  authStoppedWorkspaces: (v) => Array.isArray(v) && v.length <= 16 && v.every(x => typeof x === 'string' && INSTANCE_ID_RE.test(x)),
  // LIN-4632 (for R2, LIN-4625, and R4's gate, LIN-4627). runnerContractVersion is the runner contract
  // version the consumer is pinned to: the top-level "version" of lib/runner-kit/contract.json (and of
  // Simple Dispatcher's byte copy, test/fixtures/runner-contract.json). It is NOT `version` above, which is
  // the consumer's own software version. A positive integer; 0 is no contract, so it is dropped.
  runnerContractVersion: isSafePositiveInt,
  // How many live records hold only the old step key (the old name of `stepId` in the R1 table,
  // docs/architecture/runs-and-steps.md, spelled only in lib/wire-names.js) and no `stepId`: Simple
  // Dispatcher's sessions.json records and its outbox entries.
  // 0 is a reading and is kept: R4 waits for every host to read 0. An absent count was not sent, which the
  // gate reads as unknown, so a consumer that cannot count leaves it out rather than sending 0.
  oldStepKeySessionCount: isSafeNonNegInt,
  oldStepKeyOutboxCount: isSafeNonNegInt
};

/**
 * The keys parseHeartbeat accepts after the required five, in the order it reads them. HEARTBEAT_FIELDS
 * must be the required keys followed by these; tests/unit/consumer-heartbeat.test.js holds the two lists
 * equal (LIN-4632), since the parser reads OPTIONAL while consumers pin HEARTBEAT_FIELDS.
 */
export const OPTIONAL_FIELDS = Object.freeze(Object.keys(OPTIONAL));

/**
 * Parse a heartbeat body. Never throws.
 *
 * @param {*} body
 * @returns {Object|null} only allowlisted, valid fields, or null when a
 *   required field is missing or invalid.
 */
export function parseHeartbeat(body) {
  try {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
    if (body.schema !== HEARTBEAT_SCHEMA) return null;
    if (typeof body.consumerKind !== 'string' || !CONSUMER_KIND_RE.test(body.consumerKind)) return null;
    if (typeof body.instanceId !== 'string' || !INSTANCE_ID_RE.test(body.instanceId)) return null;
    if (!isIso(body.sentAt)) return null;
    const { intervalMs } = body;
    if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) return null;

    const parsed = {
      schema: HEARTBEAT_SCHEMA,
      consumerKind: body.consumerKind,
      instanceId: body.instanceId,
      sentAt: body.sentAt,
      intervalMs
    };
    for (const [key, valid] of Object.entries(OPTIONAL)) {
      const value = body[key];
      if (value !== undefined && valid(value)) parsed[key] = value;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The GET entry for one stored doc.
 *
 * @param {Object} doc - a consumer-heartbeats doc
 * @param {Date} now
 */
export function buildHeartbeatView(doc, now) {
  const receivedAt = new Date(doc.receivedAt);
  const ageMs = Math.max(0, now.getTime() - receivedAt.getTime());
  return {
    consumerKind: doc.consumerKind,
    instanceId: doc.instanceId,
    receivedAt: receivedAt.toISOString(),
    ageMs,
    stale: ageMs > HEARTBEAT_STALE_FACTOR * doc.fields.intervalMs,
    clockSkewMs: doc.clockSkewMs,
    fields: doc.fields
  };
}
