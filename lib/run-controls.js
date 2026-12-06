// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Run controls, derived from facts (LIN-3849, part of LIN-3846).
 *
 * Replaces the per-user `dispatch` and `proxy` switches. Nobody should have to
 * find a setting to make Harbour work, so the bits the UI needs are read
 * from what the server already knows:
 *
 *   owner       = the viewer is the workspace owner, whatever state any key is in
 *                 (LIN-4735). The side rail reads this bit and never key state, so
 *                 setting up, or letting lapse, a dispatcher, runner or agent key
 *                 never reshapes it (lib/places.js, lib/components/frame.js). It is
 *                 exactly `runControls || runSetup`.
 *   runControls = the viewer is the workspace owner AND the workspace has a way
 *                 to take work (a live Claude Code runner key or a live Simple
 *                 Dispatcher key): `canTakeWork(takingWorkOf(...))`, the one
 *                 spelling of the rule (lib/taking-work.js, LIN-4698), which
 *                 Settings reads too
 *   runSetup    = the viewer is the owner and there is NO way to run yet (a
 *                 fresh workspace, or every key lapsed): the owner-only "set up ›"
 *                 rung on a prompt, leading to Settings › Taking work, where either
 *                 way's first key is made. `runControls` alone is false
 *                 for a member and for a keyless owner alike, so it cannot tell
 *                 the two apart.
 *
 * Key tools (the Proxy page, making keys, +proxy, Autopilot) no longer have a
 * flag at all: they are always on, and the server's owner checks for
 * grant-carrying keys are unchanged.
 *
 * Both token stores' `listTokens` swallow errors and return `[]`, and neither
 * filters expiry (rows linger until the hourly cleanup). So an outage reads as
 * "no key" (closed) and the expiry check lives here, not in the stores.
 * Revoked means the row is deleted, so "row exists" is the revoked check.
 */

import { readOwnerSeamStatus } from './workspace-owner.js';
import { getFeatureFlags } from './feature-defaults.js';
import { takingWorkOf, canTakeWork } from './taking-work.js';

const NONE = Object.freeze({ owner: false, runControls: false, runSetup: false });

/**
 * @param {Object} deps
 * @param {function({workspaceId: string, accountId: string}): *} deps.ownerCheck - the owner seam
 * @param {{listTokens: function(string): Promise<Array>}} deps.proxyTokenStore
 * @param {{listTokens: function(string): Promise<Array>}} deps.dispatchTokenStore
 * @param {function(): number} [deps.now]
 * @returns {function({workspace: {id: string, urlKey: string}, accountId: ?string}): Promise<{owner: boolean, runControls: boolean, runSetup: boolean}>}
 */
export function createRunControlsResolver({ ownerCheck, proxyTokenStore, dispatchTokenStore, now = Date.now }) {
  return async function resolveRunControls({ workspace, accountId } = {}) {
    if (!workspace?.id || !workspace?.urlKey || !accountId) return NONE;
    const { status } = await readOwnerSeamStatus(() => ownerCheck({ workspaceId: workspace.id, accountId }));
    // Not the owner (or owner unknown / ownerless / check unavailable): fail
    // closed, and do not touch the token stores at all.
    if (status !== 'owner') return NONE;
    let live = false;
    try {
      const [proxyRows, dispatchRows] = await Promise.all([
        proxyTokenStore.listTokens(workspace.urlKey),
        dispatchTokenStore.listTokens(workspace.urlKey)
      ]);
      // Either way lets the owner run. What counts as a live key of each way (a runner key is a
      // row carrying `take`; a consumed bootstrap is not) is decided in takingWorkOf alone, which applies one take-grant rule (lib/settings-keys.js) and one liveness rule.
      live = canTakeWork(takingWorkOf({ proxyRows, dispatchRows, now: now() }));
    } catch {
      // Both stores catch and return [] today, so this is belt and braces and
      // not outage evidence; a throw still closes the controls.
      live = false;
    }
    return live ? { owner: true, runControls: true, runSetup: false } : { owner: true, runControls: false, runSetup: true };
  };
}

// Late-bound, like the proxy token store's owner-check seam: server.js builds the stores
// after the route modules are imported. Unset (a unit test that never wires it)
// fails closed.
let resolver = null;
const memo = new WeakMap();

export function setRunControlsResolver(fn) {
  resolver = typeof fn === 'function' ? fn : null;
}

/**
 * The resolver alone, for a path with no `req` (the post-401 re-render only has
 * `workspace` and `session`). No memo.
 */
export async function resolveRunControls({ workspace, accountId }) {
  if (!resolver) return NONE;
  try {
    return await resolver({ workspace, accountId: accountId || null });
  } catch {
    return NONE;
  }
}

/**
 * Feature flags for a rendered page: the stored per-user flags plus the two
 * derived bits. Memoised per request (never per workspace, or a member would
 * inherit an owner's `true`), with no cross-request cache so a revoked key
 * removes the controls on the next page load.
 *
 * @param {Object} req - needs `req.workspace` and `req.session`
 * @returns {Promise<Object>}
 */
export async function requestFeatureFlags(req) {
  const base = getFeatureFlags(req.session);
  let pending = memo.get(req);
  if (!pending) {
    pending = resolveRunControls({ workspace: req.workspace, accountId: req.session?.accountId });
    memo.set(req, pending);
  }
  const controls = await pending;
  return { ...base, ...controls, liveConsole: liveConsoleOn(req.session?.features?.liveConsole, controls.owner) };
}

/**
 * LIN-3977: whether Live Console is on for this user. The stored flag is sparse
 * (only a toggled key is written), so "unset" and "off" are told apart here, from
 * the RAW stored value: a stored `false` opts out, a stored `true` opts in, and
 * with no stored flag the workspace owner gets it. LIN-4735: the default follows
 * `owner`, not a live key, so Live (a rail place) does not come and go with a key;
 * a stored choice is the person's own act and still wins. Everyone else keeps
 * today's behaviour. One helper for the page, the events endpoint and the Home
 * re-render, so the three cannot disagree.
 *
 * @param {boolean|undefined} stored - `session.features.liveConsole`, raw
 * @param {boolean} owner - the viewer-is-the-owner bit
 * @returns {boolean}
 */
export function liveConsoleOn(stored, owner) {
  if (stored === false) return false;
  return stored === true || owner === true;
}
