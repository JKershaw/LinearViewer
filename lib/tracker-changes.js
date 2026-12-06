// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/tracker-changes.js — "the workspace changed" (LIN-4648 decision 7).
 *
 * Every successful tracker write made through Harbour calls `workspaceChanged` once, after the write, wherever it lives:
 * providers do not know the workspace, so the write sites do. server.js installs the one listener at boot
 * (`setWorkspaceChangeListener`): it marks every held page copy of the workspace dirty, so the next page anyone opens
 * shows the change, and refreshes the writer's own copy when the write site has the writer's workspace in hand.
 *
 * tests/unit/lin-4648-write-sites.test.js scans for provider write calls outside lib/providers/ and fails on any file that
 * makes one without calling `workspaceChanged`, so a write path added later cannot leave a stale copy behind.
 *
 * The listener never fails a write: a throw is logged and the write's answer stands.
 */

let listener = null;

/**
 * Install the listener. server.js calls this once; a test installs its own and restores it.
 * @param {((change: {urlKey: string, accountId?: string|null, workspace?: Object|null}) => void)|null} fn
 * @returns {Function|null} the listener it replaced
 */
export function setWorkspaceChangeListener(fn) {
  const previous = listener;
  listener = typeof fn === 'function' ? fn : null;
  return previous;
}

/**
 * The workspace's tracker data changed through Harbour.
 * @param {{urlKey: string, accountId?: string|null, workspace?: Object|null}} change - the workspace's key; the writer's
 *   account, and the writer's workspace object when the write site holds one (a session write)
 */
export function workspaceChanged(change) {
  if (!change?.urlKey || !listener) return;
  try {
    listener(change);
  } catch (err) {
    console.error(`[tracker-changes] listener failed for ${change.urlKey}:`, err);
  }
}
