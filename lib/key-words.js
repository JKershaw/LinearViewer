// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The words Settings › Agent access uses for a key a copied prompt or a run made (LIN-4699).
 * One table, so a label never reaches the page raw and is never spelled a second way: KEY_NAMES
 * is read by the key list (lib/settings-keys.js) alone; NEW_KEY_PLACE, KEY_LIFETIMES and
 * GROUP_NOTES are also read by lib/render-settings-workspace.js, lib/render-proxy.js,
 * lib/render-dispatch.js, lib/proxy-instructions.js and routes/proxy-halt.js.
 *
 * A key's group (`madeBy`, lib/settings-keys.js) says who made it; the label only picks its
 * name inside that group. Labels are fixed by the mint sites listed beside each entry. An
 * unknown label falls back to the group's generic name; it never prints as itself.
 * `tests/unit/lin-4699-agent-keys.test.js` fails when a mint site in lib/ or routes/ uses a
 * label this table does not name.
 *
 * The lifetimes each group's note states are read from the mint constants here, never typed.
 */

import {
  DEFAULT_TOKEN_TTL_SECONDS,
  BOOTSTRAP_TOKEN_TTL_SECONDS,
  WORKING_TOKEN_TTL_SECONDS,
  PROMPT_PROXY_TOKEN_TTL_SECONDS
} from './proxy-tokens.js';
import { LIFETIME_PROFILES } from './proxy-scopes.js';

export const KEY_NAMES = Object.freeze({
  copy: Object.freeze({
    // public/common.js, the +proxy toggle on a task's prompt (routes/proxy-tokens-admin.js gives it 48h).
    'prompt-proxy': 'Prompt copied from a task',
    // COPY_PURPOSES.driver: a forced copy from Autopilot, Flight Companion or Passage Planner.
    'prompt-driver': 'Autopilot, Flight Companion or Passage Planner prompt',
    // Connect an agent's Agent Prompt (public/proxy.js): read-only / read-write, and COPY_PURPOSES.agent.
    'agent-prompt': 'Connect an agent prompt',
    'agent-prompt-dispatch': 'Connect an agent prompt'
  }),
  run: Object.freeze({
    // lib/proxy-preamble.js default: every queued run's own key.
    'dispatch-bootstrap': 'Queued run',
    // lib/dispatch-entrance.js
    'kickoff-bootstrap': 'Autopilot run',
    'periodical-bootstrap': 'Periodic review',
    // lib/wake-credential.js: a parent session woken by its child's report.
    'wake-bootstrap': 'Woken run',
    // routes/workspace-api-feedback.js
    'feedback-triage': 'Feedback triage run',
    'feedback-autopilot': 'Feedback Autopilot run',
    // routes/dispatch.js: the runner's refire broker.
    'refire-broker': 'Claude Code runner refire',
    // routes/collective.js
    collective: 'Collective participant'
  })
});

/** Where a key is made by hand: the one place (LIN-4699). Every page, error and doc that sends a person there names it so. */
export const NEW_KEY_PLACE = 'Settings › Agent access › New key';

export const FALLBACK_NAMES = Object.freeze({ copy: 'Copied prompt', run: 'Run' });

const own = (table, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key);

/**
 * A copy's or run's key, named in plain words from its label. Null for a key a person made
 * (its own name, the label they typed, is what the list shows).
 * @param {'hand'|'copy'|'run'} madeBy
 * @param {string|null|undefined} label
 * @returns {string|null}
 */
export function keyNameOf(madeBy, label) {
  const table = KEY_NAMES[madeBy];
  if (!table) return null;
  return own(table, label) ? table[label] : FALLBACK_NAMES[madeBy];
}

const hours = (seconds) => Math.round(seconds / 3600);

/** "48 h", or "24–48 h" when the keys in a group differ, so the note is true for every one. */
function hoursPhrase(secondsList) {
  const hs = [...new Set(secondsList.map(hours))].sort((a, b) => a - b);
  return hs.length === 1 ? `${hs[0]} h` : `${hs[0]}–${hs[hs.length - 1]} h`;
}

/**
 * The lifetimes every key in a group has, from the constants each mint uses:
 *   - hand: Settings' New key, the store default (90 days).
 *   - copy: a copy is a single-use bootstrap (grant-less: BOOTSTRAP_TOKEN_TTL_SECONDS; the
 *     driver / read-write + dispatch copies: the `worker` profile). Once picked up, the working
 *     key lasts WORKING_TOKEN_TTL_SECONDS (grant-less exchange) or the `worker` profile's working
 *     TTL. A non-bootstrap `prompt-proxy` mint is a key of its own, PROMPT_PROXY_TOKEN_TTL_SECONDS.
 *   - run: the same bootstrap and working lifetimes (lib/proxy-preamble.js, routes/dispatch.js).
 */
export const KEY_LIFETIMES = Object.freeze({
  handDays: Math.round(DEFAULT_TOKEN_TTL_SECONDS / 86400),
  pickUp: hoursPhrase([BOOTSTRAP_TOKEN_TTL_SECONDS, LIFETIME_PROFILES.worker.bootstrapTtlSeconds]),
  copyLasts: hoursPhrase([WORKING_TOKEN_TTL_SECONDS, LIFETIME_PROFILES.worker.workingTtlSeconds, PROMPT_PROXY_TOKEN_TTL_SECONDS]),
  runLasts: hoursPhrase([WORKING_TOKEN_TTL_SECONDS, LIFETIME_PROFILES.worker.workingTtlSeconds])
});

/** The note under each group: who made the keys in it, and how long every one of them lasts. */
export const GROUP_NOTES = Object.freeze({
  hand: `Made with New key. A new key lasts ${KEY_LIFETIMES.handDays} days; each row shows its own expiry.`,
  copy: `Made when you copy a prompt. Unused, each ends in ${KEY_LIFETIMES.pickUp}; picked up, it lasts ${KEY_LIFETIMES.copyLasts}.`,
  run: `Harbour makes one for each run. Unused, each ends in ${KEY_LIFETIMES.pickUp}; picked up, it lasts ${KEY_LIFETIMES.runLasts}.`
});
