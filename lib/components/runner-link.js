// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * "Harbour can also run steps for you, on your own machine. Set up Simple Dispatcher or the Claude Code runner ›"
 * (LIN-3098 S4b; words LIN-3968, LIN-4698) — the server-rendered twin of
 * `PromptSection.runnerLinkHtml` (public/prompt-section.js). Byte-identical
 * markup, so every surface where a task opens carries the same link: the tree
 * view's task detail (lib/render.js) and the Swim popover (lib/render-swim.js);
 * Swipe renders its card client-side through the public twin.
 *
 * Always shown (LIN-3849: there are no proxy/dispatch switches any more).
 * LIN-4698: it goes to Settings › Taking work, which offers both ways of taking
 * work, each with its own key: Simple Dispatcher (its key is made there) and the
 * Claude Code runner (whose key is made on /runner, linked from there). It used to
 * go straight to /runner, so every "Set up a runner" link meant the Claude Code
 * runner, never Simple Dispatcher.
 */
import { escapeHtml } from '../utils/html.js';
import { settingsAreaUrl } from '../settings-areas.js';

/** @param {string} urlKey */
export function runnerSetupHref(urlKey) {
  return settingsAreaUrl(urlKey || '', 'taking-work');
}

/** @param {string} urlKey @returns {string} the link's HTML */
export function renderRunnerLink(urlKey) {
  return `Harbour can also run steps for you, on your own machine. <a class="opened-task-runner-link" href="${escapeHtml(runnerSetupHref(urlKey))}" data-testid="opened-task-runner-link">Set up Simple Dispatcher or the Claude Code runner ›</a>`;
}
