/**
 * The two ways a workspace takes work, as two facts (LIN-4698).
 *
 * Harbour has two ways to take queued work, and each is set up on its own:
 *
 *   - Simple Dispatcher: a program on the owner's machine that polls Harbour with a
 *     long-lived key from the dispatch token store (lib/dispatch-tokens.js).
 *   - The Claude Code runner: the owner's own Claude Code session, holding a short-lived
 *     proxy key that carries the `take` grant, minted from the pasted prompt on /runner.
 *
 * Before this module Settings asked one either-one question ("is there some way to take
 * work?") and folded both ways' last use into one "Last poll", so it said "Runner ready"
 * with only a dispatcher key, and one way could look healthy while the other was dead.
 * Everything Settings says about the state of taking work is now computed here, per way.
 *
 * Run controls keep the either-one rule on purpose: either way lets the owner dispatch.
 * `canTakeWork` below is that rule, spelled once: `createRunControlsResolver`
 * (lib/run-controls.js) and the Settings places that want it (halt controls, Models) all
 * call it.
 *
 * Pure: the route passes the two stores' rows and the clock.
 *
 * "Working" is one limit, NOBODY_LISTENING_MS (lib/consumer-poll-warning.js), the single
 * limit Harbour already uses for "nobody is listening". A key used longer ago than that
 * reads "not seen lately". Stated limit: a key's last use is its last call to Harbour, not
 * a poll or a heartbeat (`validateToken` bumps `lastUsedAt` on every call), so the page
 * says "last used", never "polling".
 */

import { isLiveKey } from './settings-keys.js';
import { NOBODY_LISTENING_MS } from './consumer-poll-warning.js';

const hasTake = (row) => Array.isArray(row?.grants) && row.grants.includes('take');

/** An unexchanged runner bootstrap: the prompt was copied, nobody has picked it up yet. */
const isWaitingBootstrap = (row) => row.kind === 'bootstrap' && !row.consumed;

function latestIso(rows) {
  let best = null;
  for (const row of rows) {
    const t = Date.parse(row.lastUsedAt);
    if (Number.isFinite(t) && (!best || t > best.t)) best = { t, v: row.lastUsedAt };
  }
  return best ? best.v : null;
}

function wayOf(live, now, { waiting = false } = {}) {
  const lastUsedAt = latestIso(live);
  let state = 'none';
  if (live.length) state = lastUsedAt ? 'seen' : (waiting ? 'waiting' : 'unused');
  const recent = Boolean(lastUsedAt) && now - Date.parse(lastUsedAt) <= NOBODY_LISTENING_MS;
  return { state, liveCount: live.length, lastUsedAt, recent };
}

/**
 * @param {Object} args
 * @param {Array} [args.proxyRows] - ProxyTokenStore.listTokens(urlKey)
 * @param {Array} [args.dispatchRows] - DispatchTokenStore.listTokens(urlKey)
 * @param {number} [args.now]
 * @returns {{dispatcher: Way, runner: Way}} where Way is
 *   `{ state: 'none'|'waiting'|'unused'|'seen', liveCount: number, lastUsedAt: ?string, recent: boolean }`.
 *   `waiting` is the runner's only: every live runner key is an unexchanged bootstrap.
 */
export function takingWorkOf({ proxyRows = [], dispatchRows = [], now = Date.now() } = {}) {
  const rowsOf = (rows) => (Array.isArray(rows) ? rows : []);
  const dispatchLive = rowsOf(dispatchRows).filter(row => row && isLiveKey(row, now));
  const runnerLive = rowsOf(proxyRows).filter(row => row && hasTake(row) && isLiveKey(row, now));
  return {
    dispatcher: wayOf(dispatchLive, now),
    runner: wayOf(runnerLive, now, { waiting: runnerLive.length > 0 && runnerLive.every(isWaitingBootstrap) })
  };
}

/** Either way is set up: the run-controls rule (lib/run-controls.js calls this; so does Settings). */
export function canTakeWork(takingWork) {
  return Boolean(takingWork) && (takingWork.dispatcher.state !== 'none' || takingWork.runner.state !== 'none');
}

/**
 * The sidebar's state for the Taking work area: one distinct short state per combination
 * (each at most STATE_MAX_LENGTH, lib/settings-areas.js). A fresh workspace reads "Not set up".
 */
export function takingWorkStateText(takingWork) {
  const d = takingWork?.dispatcher?.state && takingWork.dispatcher.state !== 'none';
  const r = takingWork?.runner?.state && takingWork.runner.state !== 'none';
  if (d && r) return 'Both keys';
  if (d) return 'Dispatcher key';
  if (r) return 'Runner key';
  return 'Not set up';
}

/**
 * Whether one way is working, in words: the status line both sections of the Taking work
 * area and Health share. `formatWhen(iso)` is the caller's relative-time formatter.
 * `tone` is 'ok' (used within the limit), 'warn' (used, but not lately) or '' (nothing to say yet).
 */
export function wayStatus(way, formatWhen) {
  switch (way?.state) {
    case 'waiting': return { text: 'Prompt copied, not picked up yet', tone: '' };
    case 'unused': return { text: 'Key made, not used yet', tone: '' };
    case 'seen': return way.recent
      ? { text: `Last used ${formatWhen(way.lastUsedAt)}`, tone: 'ok' }
      : { text: `Last used ${formatWhen(way.lastUsedAt)}, not seen lately`, tone: 'warn' };
    default: return { text: 'No key yet', tone: '' };
  }
}
